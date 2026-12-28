/**
 * Plans (called stories in the code and on disk): a piece of work planned
 * with Claude, as a graph of subtasks.
 *
 * Each story is a folder in the app's data folder, `stories/<id>/` (see
 * docs/plans.md). Claude writes the plan as files there — the graph, the
 * plan, the memory — and the app follows their changes (lib/planWatch) and
 * redraws. The app writes the layout and the sessions list.
 */

import { Graph as LayoutGraph, layout as runLayout, type LayoutOptions } from "@dagrejs/dagre";
import { isPermissionGranted, sendNotification } from "@tauri-apps/plugin-notification";
import { fetchPrStates, prKey, type PrState } from "./github";
import {
  claudeContext,
  type ContextUse,
  findClone,
  pathExists,
  planRead,
  ptyRunning,
  ptyStoryClaude,
  storeDir,
  storeChangeGraph,
  storeList,
  storeMigratePlan,
  storeAppend,
  storeRead,
  storeRecordGithub,
  storeSwap,
  storeWrite,
  type PlanFiles,
  type PrSeen,
  type StopReason,
} from "./native";
import { askSince, planSaveFailed, planText, savingPlanText, takePlanFiles } from "./planFiles";
import { expandHome } from "./repos";
import { SUGGESTED_CODE_FOLDER } from "./setup";
import { getState, setPersisted, setRuntime, toast } from "./store";
import { dayOf, jiraSprintUrl, timeOf } from "./text";
import type { PrSnapshot, Settings, StoryEntry } from "./types";
import { goToSubtask } from "./views";
// The plan files live in plan-files/, shared with the koda CLI (src-tauri/koda-plans).
import CLAUDE_MD from "../../plan-files/CLAUDE.md?raw";
import PLANNER_ROLE_TEXT from "../../plan-files/roles/planner.md?raw";
import TASK_ROLE_TEXT from "../../plan-files/roles/task.md?raw";
import GRAPH_SCHEMA_TEXT from "../../plan-files/graph.schema.json?raw";
import MEMORY_TEMPLATE from "../../plan-files/memory.md?raw";
import APP_FILES_VERSION_TEXT from "../../plan-files/version?raw";

// --- the files --------------------------------------------------------------

/** story.json: what the story is. Claude fills it in as the work takes shape. */
export interface StoryFile {
  title?: string;
  /** The Jira ticket it's for, if any, such as "PAY-1234". */
  ticket?: string;
  /** Repositories it touches, as "owner/repo". */
  repos?: string[];
  /** Where its task Claudes run; the folder that holds its repos when not set. */
  workspace?: string;
}

export const NODE_STATUSES = ["todo", "in_progress", "in_review", "done", "blocked"] as const;
export type NodeStatus = (typeof NODE_STATUSES)[number];

/** A PR a subtask needs: planned, or opened once it has a number. */
export interface PlannedPr {
  repo: string;
  title: string;
  number?: number;
  /** The worktree its branch is checked out in, as an absolute path (or ~/…). Claude records it. */
  worktree?: string;
}

export interface GraphNode {
  id: string;
  title: string;
  ticket?: string;
  status: NodeStatus;
  summary?: string;
  /** One line on where the work is right now, while it moves. */
  now?: string;
  /** Per repo, in stack order from the bottom. */
  prs: PlannedPr[];
  /** Units of work that aren't PRs (in a repo that commits straight to its main branch, say). Claude keeps their status. */
  steps?: Step[];
}

/** blocked: done on our side and waiting on someone else, such as another team's answer. */
export const STEP_STATUSES = ["todo", "in_progress", "done", "blocked"] as const;
export type StepStatus = (typeof STEP_STATUSES)[number];

export const STEP_LABEL: Record<StepStatus, string> = {
  todo: "to do",
  in_progress: "in progress",
  done: "done",
  blocked: "blocked",
};

/** A step's status in words, with what a blocked one waits on: "blocked on design team's answer". */
export const stepLabel = (s: Step) =>
  s.status === "blocked" && s.blockedOn ? `blocked on ${s.blockedOn}` : STEP_LABEL[s.status];

/** A unit of work whose status Claude keeps, with the commits that did it. */
export interface Step {
  title: string;
  status: StepStatus;
  /** What a blocked step waits on, like "design team's answer". */
  blockedOn?: string;
  /** The repo its commits are in, as "owner/repo", for links. */
  repo?: string;
  /** Commit shas, short or full. */
  commits?: string[];
}

export interface Graph {
  version: 1;
  nodes: GraphNode[];
  /** `to` needs `from` first. */
  edges: { from: string; to: string }[];
  /** Series of subtasks shown as one card: each needs the one before it. */
  groups?: StoryGroup[];
  /** Frames around what belongs together: subtasks, series and other areas. */
  areas?: Area[];
}

export interface StoryGroup {
  id: string;
  title: string;
  /** Subtask ids, in the order they're done. */
  nodes: string[];
}

/**
 * A frame around cards that belong together (a subsystem, a team, a
 * phase). Unlike a series, its cards keep their place and their arrows.
 * Everything is directly in at most one area, so areas nest as a tree.
 */
export interface Area {
  id: string;
  title: string;
  /** Subtasks on their own (not in a series). */
  nodes?: string[];
  /** Series groups, by group id. */
  groups?: string[];
  /** Areas inside this one, by area id. */
  areas?: string[];
}

export type Direction = "vertical" | "horizontal";

export interface Point {
  x: number;
  y: number;
}

/** layout.json: where nodes are, and the view. The app's alone. */
export interface Layout {
  /** By node id, and by `group:<id>` for groups. */
  positions: Record<string, Point>;
  viewport?: { x: number; y: number; zoom: number };
  /** How each group stacks its subtasks; vertical when not set. */
  directions?: Record<string, Direction>;
  /**
   * Cards Koda placed itself (see lib/placement), by id: what placed them. A
   * card is placed again when that changes, until I drag it or tidy up.
   */
  placed?: Record<string, string>;
}

/** The layout once I've moved these cards myself: Koda no longer places them. */
export function touched(layout: Layout, ids: string[]): Pick<Layout, "placed"> {
  if (!layout.placed || !ids.some((i) => i in layout.placed!)) return {};
  return { placed: Object.fromEntries(Object.entries(layout.placed).filter(([k]) => !ids.includes(k))) };
}

export interface Session {
  id: string;
  startedAt: string;
  lastOpenedAt: string;
  /** How it started: the story's first conversation, or a fresh start from the memory. */
  kind: "first" | "fresh" | "task";
  /** A task's: the subtask it works on. */
  node?: string;
  /** A task's: the workspace it runs in. The plan's own conversations run in its folder. */
  cwd?: string;
  /** A task's: its repos' checkouts at its last launch (path null: no clone found), for `koda prime`'s work hook. */
  checkouts?: RepoCheck[];
  /** When I last looked at it after it finished its turn (ms), so "done" (or "error") stops showing. */
  seenAt?: number;
}

/**
 * What a conversation is doing, from the hooks it was started with: ready
 * (started, nothing asked yet), working, waiting for you (a permission prompt
 * or a question), done (its turn is over: a reply for you), error (an API
 * error stopped its turn), ended (it exited).
 */
export type SessionState = "ready" | "working" | "waiting" | "done" | "error" | "ended";
export interface SessionStatus {
  state: SessionState;
  /** When it got there, in ms. */
  at: number;
  /** Ended: when it last replied or stopped on an error, if that was its last turn (ms). */
  replied?: number;
  /** Error, or ended after one: what it said, "" when it isn't known. */
  error?: string;
}

const STATES: SessionState[] = ["ready", "working", "waiting", "done", "error", "ended"];

/** The error's words from the StopFailure hook's input, as the status file keeps it. */
function errorText(input: string): string {
  try {
    const text: unknown = JSON.parse(input).last_assistant_message;
    const line = typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
    return line.length > 300 ? `${line.slice(0, 299)}…` : line;
  } catch {
    return "";
  }
}

/**
 * A status file: `<state> <unix seconds>`; for error, the hook's input after
 * it; for ended, when it last replied, or when it stopped, `error` and that input.
 */
export function parseStatus(text: string | null): SessionStatus | null {
  const line = (text ?? "").trim();
  const [state, secs, replied, failed] = line.split(/\s+/, 4);
  if (!STATES.includes(state as SessionState) || !Number(secs)) return null;
  const st: SessionStatus = { state: state as SessionState, at: Number(secs) * 1000 };
  if (state === "ended" && Number(replied)) st.replied = Number(replied) * 1000;
  if (state === "error" || (st.replied && failed === "error")) {
    const input = line.indexOf("{");
    st.error = input < 0 ? "" : errorText(line.slice(input));
  }
  return st;
}

/** "working" that hasn't changed for this long is a conversation that died without saying so. */
const STALE_WORKING_MS = 6 * 3600_000;

/**
 * A conversation's status as it should be shown. "done" is a reply I haven't
 * seen, "error" a stop I haven't: it goes once I've looked at the conversation since, and stays when the
 * conversation ends before I have. Otherwise nothing once it has ended or gone
 * quiet.
 */
export function liveStatus(s: SessionStatus | undefined, now = Date.now(), seenAt = 0): SessionStatus | null {
  if (s?.state === "ended" && s.replied && s.replied > seenAt)
    return s.error === undefined ? { state: "done", at: s.replied } : { state: "error", at: s.replied, error: s.error };
  if (!s || s.state === "ended") return null;
  if ((s.state === "done" || s.state === "error") && seenAt >= s.at) return null;
  if ((s.state === "working" || s.state === "waiting") && now - s.at > STALE_WORKING_MS) return null;
  return s;
}

/** Its Claude has something for me: a question, an error that stopped it, or a reply I haven't seen. */
export const wantsMe = (state: SessionState | null | undefined): boolean =>
  state === "waiting" || state === "error" || state === "done";

/** "Claude stopped on an error: API Error: …" */
export const stoppedText = (error?: string) => `Claude stopped on an error${error ? `: ${error}` : ""}`;

/** Which state shows when there are several: what needs me first. An error's work goes no further without me. */
const SHOWN_FIRST = ["waiting", "error", "working", "done"] as const;

/** What a plan's conversations add up to: waiting for you beats an error, working, then done. */
export function planActivity(
  statuses: Record<string, SessionStatus>,
  now = Date.now(),
  seen: Record<string, number> = {},
): SessionState | null {
  const live = Object.entries(statuses)
    .map(([id, s]) => liveStatus(s, now, seen[id])?.state)
    .filter(Boolean);
  return SHOWN_FIRST.find((state) => live.includes(state)) ?? null;
}

/**
 * What the graph shows Claudes doing: each subtask card's task Claudes, the
 * Planner card's conversations, and the two together for the plan's tab.
 * Conversations of subtasks no longer in the graph count nowhere, so the tab
 * never shows a dot that no card does.
 */
export function graphActivity(
  loaded: Pick<LoadedStory, "graph" | "sessions" | "statuses">,
  now = Date.now(),
): { nodes: Record<string, SessionState | null>; planner: SessionState | null; plan: SessionState | null } {
  const { graph, sessions, statuses } = loaded;
  const seen = seenTimes(sessions);
  const of = (ids: Set<string>) => Object.fromEntries(Object.entries(statuses).filter(([sid]) => ids.has(sid)));
  const nodes: Record<string, SessionState | null> = {};
  for (const n of graph.nodes) {
    const mine = new Set(sessions.filter((s) => s.kind === "task" && s.node === n.id).map((s) => s.id));
    nodes[n.id] = planActivity(of(mine), now, seen);
  }
  const planner = planActivity(of(new Set(plannerSessions(sessions).map((s) => s.id))), now, seen);
  const shown = [...Object.values(nodes), planner];
  const plan = SHOWN_FIRST.find((state) => shown.includes(state)) ?? null;
  return { nodes, planner, plan };
}

/** The errors that stopped Claudes, where graphActivity shows "error": each one's latest. */
export function graphErrors(
  loaded: Pick<LoadedStory, "graph" | "sessions" | "statuses">,
  now = Date.now(),
): { nodes: Record<string, string>; planner?: string; plan?: string } {
  const { graph, sessions, statuses } = loaded;
  const latest = (mine: Session[]) =>
    mine
      .map((s) => liveStatus(statuses[s.id], now, s.seenAt))
      .filter((s) => s?.state === "error")
      .sort((a, b) => b!.at - a!.at)[0]?.error;
  const tasks = sessions.filter((s) => s.kind === "task" && graph.nodes.some((n) => n.id === s.node));
  const nodes: Record<string, string> = {};
  for (const id of new Set(tasks.map((s) => s.node!))) {
    const error = latest(tasks.filter((s) => s.node === id));
    if (error) nodes[id] = error;
  }
  const planners = plannerSessions(sessions);
  return { nodes, planner: latest(planners), plan: latest([...tasks, ...planners]) };
}

/** When I last looked at each conversation, by session id. */
export const seenTimes = (sessions: Session[]): Record<string, number> =>
  Object.fromEntries(sessions.filter((s) => s.seenAt).map((s) => [s.id, s.seenAt!]));

/** A conversation's status as shown in a loaded story. */
export const sessionState = (loaded: LoadedStory, session: string): SessionState | null =>
  sessionStatus(loaded, session)?.state ?? null;

export function sessionStatus(loaded: LoadedStory, session: string): SessionStatus | null {
  const seenAt = loaded.sessions.find((s) => s.id === session)?.seenAt;
  return liveStatus(loaded.statuses[session], Date.now(), seenAt);
}

/** An open story's files, as last read. */
export interface LoadedStory {
  story: StoryFile;
  /** memory.md, as Claude last wrote it. */
  memory: string;
  /** What each recent conversation is doing, by session id. */
  statuses: Record<string, SessionStatus>;
  /** How much context each recent conversation's latest turn used, by session id. */
  contexts: Record<string, ContextUse>;
  /** The last graph that read cleanly. */
  graph: Graph;
  /** Why graph.json didn't read, when it doesn't. The last good graph is still shown. */
  graphError: string | null;
  layout: Layout;
  sessions: Session[];
}

export const storyPath = (id: string, file = "") => `stories/${id}${file ? `/${file}` : ""}`;

const EMPTY_GRAPH: Graph = { version: 1, nodes: [], edges: [] };

// --- reading ------------------------------------------------------------------

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

/** Read graph.json, saying what's wrong in words Claude can act on. */
export function parseGraph(text: string): Parsed<Graph> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return { ok: false, error: `graph.json isn't valid JSON: ${e instanceof Error ? e.message : String(e)}` };
  }
  const fail = (error: string): Parsed<Graph> => ({ ok: false, error: `graph.json: ${error}` });
  if (!isObject(raw)) return fail("expected an object with nodes and edges");
  if (!Array.isArray(raw.nodes)) return fail("`nodes` should be a list");
  const nodes: GraphNode[] = [];
  const ids = new Set<string>();
  for (const [i, n] of raw.nodes.entries()) {
    const at = `nodes[${i}]`;
    if (!isObject(n)) return fail(`${at} should be an object`);
    if (typeof n.id !== "string" || !n.id) return fail(`${at} needs an \`id\``);
    if (n.id.startsWith("_")) return fail(`node "${n.id}": ids starting with _ are reserved`);
    if (ids.has(n.id)) return fail(`two nodes have the id "${n.id}"`);
    ids.add(n.id);
    if (typeof n.title !== "string" || !n.title) return fail(`node "${n.id}" needs a \`title\``);
    const status = n.status ?? "todo";
    if (!NODE_STATUSES.includes(status as NodeStatus)) {
      return fail(`node "${n.id}" has status "${String(status)}"; use one of ${NODE_STATUSES.join(", ")}`);
    }
    // `plan` is a spec left from before subtask folders: checked, then moved to spec.md by Koda (migratePlan).
    for (const field of ["ticket", "summary", "now", "plan"] as const) {
      if (n[field] !== undefined && typeof n[field] !== "string")
        return fail(`node "${n.id}": \`${field}\` should be text`);
    }
    const prsRaw = n.prs ?? [];
    if (!Array.isArray(prsRaw)) return fail(`node "${n.id}": \`prs\` should be a list`);
    const prs: PlannedPr[] = [];
    for (const [j, pr] of prsRaw.entries()) {
      const pat = `node "${n.id}" prs[${j}]`;
      if (!isObject(pr)) return fail(`${pat} should be an object`);
      if (typeof pr.repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(pr.repo)) {
        return fail(`${pat} needs \`repo\` as "owner/repo"`);
      }
      if (typeof pr.title !== "string") return fail(`${pat} needs a \`title\``);
      if (
        pr.number !== undefined &&
        pr.number !== null &&
        !(Number.isInteger(pr.number) && (pr.number as number) > 0)
      ) {
        return fail(`${pat}: \`number\` should be the PR's number`);
      }
      const wt = pr.worktree;
      if (wt !== undefined && wt !== null && !(typeof wt === "string" && /^(\/|~\/)./.test(wt))) {
        return fail(`${pat}: \`worktree\` should be the folder's absolute path`);
      }
      prs.push({
        repo: pr.repo,
        title: pr.title,
        ...(typeof pr.number === "number" ? { number: pr.number } : {}),
        ...(typeof wt === "string" ? { worktree: wt } : {}),
      });
    }
    const stepsRaw = n.steps ?? [];
    if (!Array.isArray(stepsRaw)) return fail(`node "${n.id}": \`steps\` should be a list`);
    const steps: Step[] = [];
    for (const [j, st] of stepsRaw.entries()) {
      const sat = `node "${n.id}" steps[${j}]`;
      if (!isObject(st) || typeof st.title !== "string") return fail(`${sat} needs a \`title\``);
      const stepStatus = st.status ?? "todo";
      if (!STEP_STATUSES.includes(stepStatus as StepStatus)) {
        return fail(`${sat} has status "${String(stepStatus)}"; use one of ${STEP_STATUSES.join(", ")}`);
      }
      const blockedOn = st.blockedOn ?? undefined;
      if (blockedOn !== undefined && typeof blockedOn !== "string") return fail(`${sat}: \`blockedOn\` should be text`);
      if (st.repo !== undefined && (typeof st.repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(st.repo))) {
        return fail(`${sat}: \`repo\` should be "owner/repo"`);
      }
      const commits = Array.isArray(st.commits) ? st.commits.filter((c): c is string => typeof c === "string") : [];
      steps.push({
        title: st.title,
        status: stepStatus as StepStatus,
        ...(blockedOn ? { blockedOn } : {}),
        ...(typeof st.repo === "string" ? { repo: st.repo } : {}),
        ...(commits.length ? { commits } : {}),
      });
    }
    nodes.push({
      id: n.id,
      title: n.title,
      status: status as NodeStatus,
      prs,
      ...(steps.length ? { steps } : {}),
      ...(typeof n.ticket === "string" && n.ticket ? { ticket: n.ticket } : {}),
      ...(typeof n.summary === "string" ? { summary: n.summary } : {}),
      ...(typeof n.now === "string" && n.now.trim() ? { now: n.now } : {}),
    });
  }
  const edgesRaw = raw.edges ?? [];
  if (!Array.isArray(edgesRaw)) return fail("`edges` should be a list");
  const edges: Graph["edges"] = [];
  for (const [i, e] of edgesRaw.entries()) {
    if (!isObject(e) || typeof e.from !== "string" || typeof e.to !== "string") {
      return fail(`edges[${i}] should be { "from": id, "to": id }`);
    }
    for (const end of [e.from, e.to]) if (!ids.has(end)) return fail(`edges[${i}] names "${end}", which isn't a node`);
    if (e.from === e.to) return fail(`edges[${i}] goes from "${e.from}" to itself`);
    edges.push({ from: e.from, to: e.to });
  }
  const groupsRaw = raw.groups ?? [];
  if (!Array.isArray(groupsRaw)) return fail("`groups` should be a list");
  const groups: StoryGroup[] = [];
  const grouped = new Map<string, string>();
  for (const [i, g] of groupsRaw.entries()) {
    if (!isObject(g) || typeof g.id !== "string" || !g.id) return fail(`groups[${i}] needs an \`id\``);
    if (groups.some((x) => x.id === g.id)) return fail(`two groups have the id "${g.id}"`);
    if (!Array.isArray(g.nodes) || !g.nodes.every((n) => typeof n === "string")) {
      return fail(`group "${g.id}": \`nodes\` should be a list of node ids`);
    }
    // A node that's gone just leaves the group; a group with none left goes too.
    const members = [...new Set(g.nodes as string[])].filter((n) => ids.has(n));
    for (const n of members) {
      const other = grouped.get(n);
      if (other) return fail(`node "${n}" is in two groups, "${other}" and "${g.id}"`);
      grouped.set(n, g.id);
    }
    if (members.length) groups.push({ id: g.id, title: typeof g.title === "string" ? g.title : "", nodes: members });
  }
  const areas = parseAreas(raw.areas, ids, grouped, new Set(groups.map((g) => g.id)));
  if (typeof areas === "string") return fail(areas);
  return {
    ok: true,
    value: { version: 1, nodes, edges, ...(groups.length ? { groups } : {}), ...(areas.length ? { areas } : {}) },
  };
}

const AREA_LISTS = [
  ["nodes", "node", "node ids"],
  ["groups", "group", "group ids"],
  ["areas", "area", "area ids"],
] as const;

/**
 * `areas`, or what's wrong with them. Like groups, what's gone just leaves
 * (and an area left empty goes too); what's ambiguous is an error.
 */
function parseAreas(
  value: unknown,
  nodeIds: Set<string>,
  grouped: Map<string, string>,
  groupIds: Set<string>,
): Area[] | string {
  const raw = value ?? [];
  if (!Array.isArray(raw)) return "`areas` should be a list";
  const listed: { id: string; title: string; lists: Record<"nodes" | "groups" | "areas", string[]> }[] = [];
  for (const [i, a] of raw.entries()) {
    if (!isObject(a) || typeof a.id !== "string" || !a.id) return `areas[${i}] needs an \`id\``;
    const id = a.id;
    if (listed.some((x) => x.id === id)) return `two areas have the id "${id}"`;
    const lists = { nodes: [] as string[], groups: [] as string[], areas: [] as string[] };
    for (const [key, , what] of AREA_LISTS) {
      const l = a[key] ?? [];
      if (!Array.isArray(l) || !l.every((x) => typeof x === "string"))
        return `area "${id}": \`${key}\` should be a list of ${what}`;
      lists[key] = [...new Set(l as string[])];
    }
    listed.push({ id, title: typeof a.title === "string" ? a.title : "", lists });
  }
  const areaIds = new Set(listed.map((a) => a.id));
  const exists = { nodes: nodeIds, groups: groupIds, areas: areaIds };
  const parent = {
    nodes: new Map<string, string>(),
    groups: new Map<string, string>(),
    areas: new Map<string, string>(),
  };
  for (const a of listed) {
    for (const [key, kind] of AREA_LISTS) {
      a.lists[key] = a.lists[key].filter((m) => exists[key].has(m));
      for (const m of a.lists[key]) {
        if (key === "nodes" && grouped.has(m)) {
          return `node "${m}" is in group "${grouped.get(m)}": put the group in area "${a.id}" instead`;
        }
        const other = parent[key].get(m);
        if (other) return `${kind} "${m}" is in two areas, "${other}" and "${a.id}"`;
        parent[key].set(m, a.id);
      }
    }
  }
  for (const a of listed) {
    const seen = new Set<string>();
    for (let at: string | undefined = a.id; at; at = parent.areas.get(at)) {
      if (seen.has(at)) return `area "${a.id}" is inside itself`;
      seen.add(at);
    }
  }
  // An area with nothing left goes, and then so may the one it was in.
  const kept = new Set(areaIds);
  for (let changed = true; changed;) {
    changed = false;
    for (const a of listed) {
      const empty = !a.lists.nodes.length && !a.lists.groups.length && !a.lists.areas.some((x) => kept.has(x));
      if (kept.has(a.id) && empty) {
        kept.delete(a.id);
        changed = true;
      }
    }
  }
  return listed
    .filter((a) => kept.has(a.id))
    .map(({ id, title, lists }) => {
      const inner = lists.areas.filter((x) => kept.has(x));
      return {
        id,
        title,
        ...(lists.nodes.length ? { nodes: lists.nodes } : {}),
        ...(lists.groups.length ? { groups: lists.groups } : {}),
        ...(inner.length ? { areas: inner } : {}),
      };
    });
}

export function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseJson<T>(text: string | null, fallback: T, check: (v: unknown) => boolean): T {
  if (!text) return fallback;
  try {
    const v: unknown = JSON.parse(text);
    return check(v) ? (v as T) : fallback;
  } catch {
    return fallback;
  }
}

export function parseStoryFile(text: string | null): StoryFile {
  const raw = parseJson<Record<string, unknown>>(text, {}, isObject);
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const repos = Array.isArray(raw.repos) ? raw.repos.filter((r): r is string => typeof r === "string") : undefined;
  const workspace = str(raw.workspace);
  return {
    title: str(raw.title),
    ticket: str(raw.ticket),
    ...(repos?.length ? { repos } : {}),
    ...(workspace ? { workspace } : {}),
  };
}

export const parseLayout = (text: string | null): Layout => {
  const l = parseJson<Layout>(text, { positions: {} }, isObject);
  return {
    ...l,
    positions: isObject(l.positions) ? l.positions : {},
    directions: isObject(l.directions) ? l.directions : {},
    placed: isObject(l.placed) ? l.placed : {},
  };
};
const parseSessions = (text: string | null): Session[] => parseJson<Session[]>(text, [], Array.isArray);

/** What each file said when the plan in the store was made from it, so an unchanged one isn't parsed again. */
const lastText = new Map<string, string | null>();
const inFlight = new Map<string, Promise<void>>();

/** Note in <data>/stuck.log what got no answer in time, and what it waited on, to find out why later. */
const logStuck = (what: string) =>
  void storeAppend("stuck.log", `${new Date().toISOString()} ${what}`).catch(() => null);

/** Why a plan's last read failed, if it did. */
const failedReads = new Map<string, string>();

/** How long a plan's files may take to be read before a new read is made instead. */
export const READ_MS = 5_000;

/**
 * Read a story's files into the runtime store now, in one call. Open plans' changes come by themselves
 * (lib/planWatch); this is for the first look, and for what the app just wrote. Callers share a read under way, and
 * everything done in a plan waits for one: a read that gets no answer is given up, or nothing would open there again
 * until Koda restarts. (It happens: Tauri gives calls random ids and doesn't check they're free; on a clash, one never
 * settles.) What was read before then stays, and it's read once more, as one that fails is.
 */
export function refreshStory(id: string, retry = true): Promise<void> {
  const under = inFlight.get(id);
  if (under) return under;
  const since = Date.now();
  let givenUp = false;
  let timer: ReturnType<typeof setTimeout>;
  const ask = () => planRead(id, askSince(id));
  const reading: Promise<void> = Promise.race([
    ask()
      .catch(ask)
      .then(
        (got) => {
          failedReads.delete(id);
          if (takePlanFiles(got, true)) loadStory(id);
        },
        (e) => {
          // It's tried again every so often: say it once.
          if (failedReads.get(id) !== String(e)) logStuck(`plan ${id}: not read: ${e}`);
          failedReads.set(id, String(e));
        },
      ),
    new Promise<void>((ok) => {
      timer = setTimeout(() => {
        // Much longer than READ_MS: the Mac slept, or the page was busy.
        logStuck(`plan ${id}: read given up after ${Date.now() - since} ms`);
        givenUp = true;
        ok();
      }, READ_MS);
    }),
  ]).finally(() => {
    clearTimeout(timer);
    inFlight.delete(id);
    if (givenUp && retry) void refreshStory(id, false);
  });
  inFlight.set(id, reading);
  return reading;
}

/** Read a story's files after any read under way, which may be from before what the caller just did. */
export const refreshStoryAnew = (id: string): Promise<void> =>
  inFlight.get(id)?.then(() => refreshStory(id)) ?? refreshStory(id);

/** Files of an open plan changed. */
export function takePlanChanges(changed: PlanFiles) {
  if (takePlanFiles(changed, false)) loadStory(changed.id);
}

const STORY_FILES = ["story.json", "graph.json", "layout.json", "sessions.json", "memory.md"] as const;

/** Put a story in the runtime store from its files' texts. Cheap when nothing it shows changed. */
function loadStory(id: string) {
  const [storyText, graphText, layoutText, sessionsText, memoryText] = STORY_FILES.map((f) => planText(id, f));
  // Statuses of the conversations opened in the last few days.
  const recent = parseSessions(sessionsText)
    .filter((s) => Date.now() - new Date(s.lastOpenedAt).getTime() < 3 * 86400_000)
    .map((s) => s.id);
  const all = [...STORY_FILES, ...recent.map((s) => `status/${s}`)];
  const prev = getState().r.storyFiles[id];
  if (prev && all.every((f) => lastText.get(storyPath(id, f)) === planText(id, f))) return;
  const sameGraph = lastText.get(storyPath(id, "graph.json")) === graphText;
  all.forEach((f) => lastText.set(storyPath(id, f), planText(id, f)));
  const statuses: Record<string, SessionStatus> = {};
  for (const s of recent) {
    const st = parseStatus(planText(id, `status/${s}`));
    if (st) statuses[s] = st;
  }
  // A Claude on an older version wrote a spec into graph.json: Koda moves it to spec.md.
  if (graphText && hasSpecKey(graphText)) void migratePlan(id, true);
  const parsed = graphText ? parseGraph(graphText) : ({ ok: true, value: EMPTY_GRAPH } as const);
  const loaded: LoadedStory = {
    story: parseStoryFile(storyText),
    // The same object while graph.json is unchanged, so the graph can tell when it's quiet (lib/arrivals).
    graph: prev && (sameGraph || !parsed.ok) ? prev.graph : parsed.ok ? parsed.value : EMPTY_GRAPH,
    graphError: parsed.ok ? null : parsed.error,
    layout: parseLayout(layoutText),
    sessions: parseSessions(sessionsText),
    memory: memoryText ?? "",
    statuses,
    contexts: prev?.contexts ?? {},
  };
  setRuntime((r) => ({ ...r, storyFiles: { ...r.storyFiles, [id]: loaded } }));
  if (prev) tellAboutChanges(id, loaded, prev.statuses);
  // A conversation's context only grows when it takes a turn, which its status shows: read it again then.
  const stale = recent.filter((s) => contextReadAt.get(s) !== (statuses[s]?.at ?? 0));
  stale.forEach((s) => contextReadAt.set(s, statuses[s]?.at ?? 0));
  if (stale.length) void refreshContexts(id, stale);
  // Keep the tab's title and ticket in step with story.json.
  const entry = getState().p.stories[id];
  if (entry && (entry.title !== loaded.story.title || entry.ticket !== loaded.story.ticket)) {
    updateEntry(id, { title: loaded.story.title, ticket: loaded.story.ticket });
  }
}

/** For each session, the status time its context was last read at (0 before it had a status). */
const contextReadAt = new Map<string, number>();

/** Read conversations' context use from their transcripts. */
async function refreshContexts(id: string, sessions: string[]) {
  const found = await claudeContext(sessions).catch(() => ({}) as Record<string, ContextUse>);
  if (!Object.keys(found).length) return;
  setRuntime((r) => {
    const cur = r.storyFiles[id];
    return cur
      ? { ...r, storyFiles: { ...r.storyFiles, [id]: { ...cur, contexts: { ...cur.contexts, ...found } } } }
      : r;
  });
}

/** Past this much context, a conversation is getting long: each message re-reads all of it. */
export const CONTEXT_LONG = 100_000;
/** Past this, a fresh Claude that picks up from the memory is usually cheaper. */
export const CONTEXT_FRESH = 250_000;

export type ContextLevel = "ok" | "long" | "fresh";
export const contextLevel = (tokens: number): ContextLevel =>
  tokens >= CONTEXT_FRESH ? "fresh" : tokens >= CONTEXT_LONG ? "long" : "ok";

/** "142k", "1.2M" */
export const formatTokens = (n: number) =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M` : `${Math.round(n / 1000)}k`;

/**
 * A conversation just finished its turn or started waiting for you: say so,
 * unless you're looking at it. A notification when the app isn't in front,
 * a toast when another tab is.
 */
function tellAboutChanges(id: string, loaded: LoadedStory, before: Record<string, SessionStatus>) {
  for (const [session, st] of Object.entries(loaded.statuses)) {
    const was = before[session];
    if (was && was.state === st.state && was.at === st.at) continue;
    if (!was && Date.now() - st.at > 60_000) continue;
    if (!wantsMe(st.state)) continue;
    const node = loaded.sessions.find((s) => s.id === session && s.kind === "task")?.node;
    const task = node && loaded.graph.nodes.find((n) => n.id === node)?.title;
    const plan = [loaded.story.title ?? "A plan", task].filter(Boolean).join(" · ");
    const what =
      st.state === "waiting"
        ? "Claude needs you"
        : st.state === "error"
          ? "Claude stopped on an error"
          : "Claude replied";
    const looking = document.hasFocus() && getState().r.activeTab === `story:${id}`;
    if (looking) continue;
    if (document.hasFocus()) {
      toast(`${plan}: ${what.toLowerCase()}.`, "info", {
        label: "Show",
        run: () => goToSubtask(id, node ?? PLANNER),
      });
    } else {
      void isPermissionGranted()
        .then((ok) => ok && sendNotification({ title: plan, body: st.error ? stoppedText(st.error) : `${what}.` }))
        .catch(() => null);
    }
  }
}

function updateEntry(id: string, change: Partial<StoryEntry>) {
  setPersisted((p) => (p.stories[id] ? { ...p, stories: { ...p.stories, [id]: { ...p.stories[id], ...change } } } : p));
}

// --- writing --------------------------------------------------------------------

const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;

async function write(id: string, file: string, text: string) {
  await storeWrite(storyPath(id, file), text);
}

export async function saveLayout(id: string, layout: Layout) {
  const text = json(layout);
  savingPlanText(id, "layout.json", text);
  lastText.set(storyPath(id, "layout.json"), text);
  try {
    await write(id, "layout.json", text);
  } catch (e) {
    planSaveFailed(id, "layout.json");
    void refreshStoryAnew(id);
    throw e;
  }
  setRuntime((r) =>
    r.storyFiles[id] ? { ...r, storyFiles: { ...r.storyFiles, [id]: { ...r.storyFiles[id], layout } } } : r,
  );
}

/**
 * Change one of a plan's JSON files from what's on disk now. Others change them
 * too (Claude with the CLI, or the app itself, starting several Claudes at
 * once), so it's written only if it still says what was read; else the change
 * is made again, to what it says now. A file that can't be read is left alone.
 */
async function changeFile<T>(id: string, file: string, parse: (text: string | null) => T, fn: (was: T) => T) {
  for (;;) {
    const was = await storeRead(storyPath(id, file));
    if (was?.trim()) {
      try {
        JSON.parse(was);
      } catch (e) {
        throw new Error(`${file} doesn't read, so it wasn't changed: ${e instanceof Error ? e.message : String(e)}`, {
          cause: e,
        });
      }
    }
    // Every time this is false, someone else's change landed, so it ends.
    if (await storeSwap(id, file, was, json(fn(parse(was))))) break;
  }
  await refreshStory(id);
}

/**
 * Sections of memory.md by their `##` heading, for showing a few of them, or
 * all as they come without `headings`. Empty sections are left out.
 */
export function memorySections(md: string, headings?: string[]): { heading: string; body: string }[] {
  const parts = md.split(/^## +/m).slice(1);
  headings ??= parts.map((p) => p.split("\n")[0].trim());
  const out: { heading: string; body: string }[] = [];
  for (const want of headings) {
    const part = parts.find((p) => p.split("\n")[0].trim().toLowerCase() === want.toLowerCase());
    const body = part?.split("\n").slice(1).join("\n").trim();
    if (body) out.push({ heading: want, body });
  }
  return out;
}

export const renameStory = (id: string, title: string) =>
  changeFile(id, "story.json", parseStoryFile, (story) => ({ ...story, title: title.trim() || undefined }));

// --- the story's own instructions for Claude ---------------------------------

/** Bumped (in plan-files/version) when CLAUDE.md or the schema change, so open stories get the new ones. */
const APP_FILES_VERSION = APP_FILES_VERSION_TEXT.trim();

/** graph.schema.json, as Claude gets it. */
type Statuses = { status: { enum: string[] } };
export const GRAPH_SCHEMA = JSON.parse(GRAPH_SCHEMA_TEXT) as {
  properties: { nodes: { items: { properties: Statuses & { steps: { items: { properties: Statuses } } } } } };
};

/** A subtask's spec, relative to its plan's folder. */
export const specFile = (nodeId: string) => `subtasks/${nodeId}/spec.md`;
/** A subtask's memory, which its Claude writes. */
export const memoryFile = (nodeId: string) => `subtasks/${nodeId}/memory.md`;

/** Whether graph.json's text still has a subtask's spec in it (a `plan` field). */
export const hasSpecKey = (text: string) => /"plan"\s*:/.test(text);

/** When each plan was last migrated from here, so refreshes don't ask every time. */
const migratedAt = new Map<string, number>();

/**
 * Bring a plan made by an older version to this one's layout (subtask folders:
 * specs out of graph.json), as the koda CLI does when it opens one. Cheap and
 * safe to repeat; `soon` skips it when it ran in the last few seconds.
 */
async function migratePlan(id: string, soon = false) {
  if (soon && Date.now() - (migratedAt.get(id) ?? 0) < 10_000) return;
  migratedAt.set(id, Date.now());
  await storeMigratePlan(id).catch(() => false);
}

/** Write the app's own files in the story folder, when they're missing or older than this version. */
async function writeAppFiles(id: string) {
  await migratePlan(id);
  const marker = await storeRead(storyPath(id, ".claude/app-files-version")).catch(() => null);
  if (marker?.trim() === APP_FILES_VERSION) return;
  await Promise.all([write(id, "CLAUDE.md", CLAUDE_MD), write(id, "graph.schema.json", GRAPH_SCHEMA_TEXT)]);
  await write(id, ".claude/app-files-version", APP_FILES_VERSION);
}

// --- creating and opening -----------------------------------------------------

/** A folder name for a new story: 8 lowercase letters and digits. */
export function newStoryId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return [...bytes].map((b) => "abcdefghijklmnopqrstuvwxyz0123456789"[b % 36]).join("");
}

/** Stories just made with +, whose drawer starts their first Claude once. */
const justCreated = new Set<string>();

/** Whether the story was just made with + (true once). A plan set up some other way waits to be started. */
export function takeNewStory(id: string): boolean {
  return justCreated.delete(id);
}

/** What a new story starts with; an empty one without. */
export interface StoryContents {
  story: StoryFile;
  graph: Graph;
  layout: Layout;
  memory: string;
  /** By subtask. */
  specs: Record<string, string>;
}

/** Write a new story's folder. Its story.json comes last: a folder without one isn't a story. */
async function writeStory(id: string, contents?: StoryContents) {
  await writeAppFiles(id);
  await Promise.all([
    write(id, "graph.json", json(contents?.graph ?? EMPTY_GRAPH)),
    write(id, "plan.md", "# Plan\n"),
    write(id, "memory.md", contents?.memory ?? MEMORY_TEMPLATE),
    write(id, "layout.json", json(contents?.layout ?? { positions: {} })),
    write(id, "sessions.json", json([])),
    ...Object.entries(contents?.specs ?? {}).map(([node, text]) => write(id, specFile(node), text)),
  ]);
  await write(id, "story.json", json(contents?.story ?? {}));
}

/** Add a story that's already filled in, with a tab that stays in the background. Nothing in it starts. */
export async function addStory(contents: StoryContents): Promise<string> {
  const id = newStoryId();
  await writeStory(id, contents);
  const now = new Date().toISOString();
  const { title } = contents.story;
  setPersisted((p) => ({
    ...p,
    stories: { ...p.stories, [id]: { createdAt: now, openedAt: now, open: true, ...(title ? { title } : {}) } },
  }));
  setRuntime((r) => ({ ...r, tabs: [...r.tabs, { kind: "story", id }] }));
  await refreshStory(id);
  return id;
}

/** Make a new, empty story and open its tab, whose drawer starts its first Claude. */
export async function createStory() {
  const id = newStoryId();
  try {
    await writeStory(id);
  } catch (e) {
    toast(`Couldn't create the plan: ${e instanceof Error ? e.message : String(e)}`, "error");
    return;
  }
  const now = new Date().toISOString();
  justCreated.add(id);
  setPersisted((p) => ({ ...p, stories: { ...p.stories, [id]: { createdAt: now, openedAt: now, open: true } } }));
  openStoryTab(id);
  // Its drawer starts the first conversation, in the app's terminal.
  await refreshStory(id);
}

function openStoryTab(id: string) {
  const tabId = `story:${id}`;
  setRuntime((r) => ({
    ...r,
    tabs: r.tabs.some((t) => t.kind === "story" && t.id === id) ? r.tabs : [...r.tabs, { kind: "story", id }],
    activeTab: tabId,
  }));
}

/**
 * Plans turned on or off in Settings: their tabs come and go, and the ones
 * that were open come back when it's on again.
 */
export function showPlanTabs(on: boolean) {
  const { p } = getState();
  setRuntime((r) => {
    const others = r.tabs.filter((t) => t.kind !== "story");
    const plans = on
      ? Object.entries(p.stories)
          .filter(([, e]) => e.open)
          .sort((a, b) => a[1].createdAt.localeCompare(b[1].createdAt))
          .map(([id]) => ({ kind: "story" as const, id }))
      : [];
    const tabs = [...others, ...plans];
    const activeTab = !on && r.activeTab.startsWith("story:") ? "board" : r.activeTab;
    return { ...r, tabs, activeTab };
  });
}

/** Reopen a story whose tab was closed. */
export async function openStory(id: string) {
  updateEntry(id, { open: true, openedAt: new Date().toISOString() });
  openStoryTab(id);
  await writeAppFiles(id).catch(() => null);
  await refreshStory(id);
}

/** Open a plan made outside the app (with the koda CLI), which the app may not know yet. */
export async function openOutsideStory(id: string) {
  if (!getState().p.stories[id]) {
    const story = parseStoryFile(await storeRead(storyPath(id, "story.json")));
    const now = new Date().toISOString();
    setPersisted((p) => ({
      ...p,
      stories: { ...p.stories, [id]: { createdAt: now, openedAt: now, open: true, ...story } },
    }));
  }
  await openStory(id);
}

/** When a story's tab is shown: note it, and refresh its instructions for Claude. */
export function storyShown(id: string) {
  updateEntry(id, { openedAt: new Date().toISOString() });
  void writeAppFiles(id).catch(() => null);
}

/** Its tab closed; the story stays. */
export function storyClosed(id: string) {
  updateEntry(id, { open: false });
}

/** Stories without an open tab, most recently opened first. Also finds folders the app has lost track of. */
export async function closedStories(): Promise<(StoryEntry & { id: string })[]> {
  const ids = await storeList("stories").catch(() => [] as string[]);
  const { stories } = getState().p;
  for (const id of ids) {
    if (!stories[id] && /^[a-z0-9]{1,32}$/.test(id)) {
      const story = parseStoryFile(await storeRead(storyPath(id, "story.json")).catch(() => null));
      const at = new Date(0).toISOString();
      setPersisted((p) => ({
        ...p,
        stories: { ...p.stories, [id]: { createdAt: at, openedAt: at, open: false, ...story } },
      }));
    }
  }
  const known = new Set(ids);
  return Object.entries(getState().p.stories)
    .filter(([id, e]) => !e.open && known.has(id))
    .map(([id, e]) => ({ id, ...e }))
    .sort((a, b) => b.openedAt.localeCompare(a.openedAt));
}

// --- Claude ---------------------------------------------------------------------

/** The plan folder's CLAUDE.md: a pointer to `koda help`, for a Claude started there outside Koda. */
export const PLAN_POINTER = CLAUDE_MD;

/** Koda's role prompt for each of its plan Claudes, in its system prompt at every start and resume. */
export const ROLE_PROMPTS: Record<"planner" | "task", string> = {
  planner: PLANNER_ROLE_TEXT.trim(),
  task: TASK_ROLE_TEXT.trim(),
};

/** Folders the story's Claude may read: its repos' clones, or where clones live before it has any. */
async function readableDirs(story: StoryFile): Promise<string[]> {
  const { settings } = getState().p;
  const roots = settings.codeFolder ? [await expandHome(settings.codeFolder)] : [];
  if (!story.repos?.length) return roots;
  const found = await checkRepos(await defaultWorkspace(story), story.repos);
  const dirs = found.flatMap((r) => (r.path ? [r.path] : []));
  return dirs.length ? dirs : roots;
}

/** Which of Koda's Claudes a plan's conversation is: the plan's own (its planner) or a subtask's. */
export type ClaudeRole = "planner" | "task";

const roleOf = (session: Session | undefined): ClaudeRole => (session?.kind === "task" ? "task" : "planner");

/**
 * What Koda adds to a planner's or task Claude's system prompt at every start
 * and resume: its role prompt, then the user's own instructions, if any.
 */
export function systemPrompt(
  role: ClaudeRole,
  settings: Pick<Settings, "plannerInstructions" | "taskInstructions">,
): string {
  return [ROLE_PROMPTS[role], userInstructions(role, settings)].filter(Boolean).join("\n\n");
}

/**
 * The user's own instructions for a planner or task Claude (Settings ›
 * Instructions), as they're added to its system prompt at every launch, or
 * null when there are none. Koda's own texts are never changed: this only adds.
 */
export function userInstructions(
  role: ClaudeRole,
  settings: Pick<Settings, "plannerInstructions" | "taskInstructions">,
): string | null {
  const text = (role === "task" ? settings.taskInstructions : settings.plannerInstructions).trim();
  if (!text) return null;
  const who = role === "task" ? "every task Claude in Koda" : "every plan's Claude (the planner) in Koda";
  return `Instructions from the user for ${who}. Follow them alongside Koda's own:\n\n${text}`;
}

const writeSessions = (id: string, fn: (s: Session[]) => Session[]) =>
  changeFile(id, "sessions.json", parseSessions, fn);

const readSessions = async (id: string) =>
  parseSessions(await storeRead(storyPath(id, "sessions.json")).catch(() => null));

/** I've looked at a conversation that finished its turn at `at`: stop showing it as done. */
export const markSeen = (id: string, session: string, at: number) =>
  writeSessions(id, (s) => s.map((x) => (x.id === session ? { ...x, seenAt: Math.max(x.seenAt ?? 0, at) } : x)));

/** What the app's own terminal needs to run a conversation. */
export interface InAppLaunch {
  session: string;
  /** The first message of a new conversation; null resumes it, or starts it with none when it has no transcript yet. */
  prompt: string | null;
  /** Resume it with `prompt` as its next message. */
  resume?: boolean;
  addDirs: string[];
  /** Where it runs: a task Claude's own folder (or, from before, its workspace), or null for the plan's folder. */
  cwd: string | null;
  /** Its role prompt and the user's instructions, added to its system prompt; none when absent or null. */
  system?: string | null;
}

/**
 * Attach the drawer to a conversation that's running. Should its terminal have
 * exited meanwhile, it restarts with its role prompt and the user's
 * instructions, as any resume does.
 */
export const attachLaunch = (s: Session, cwd: string | null = null): InAppLaunch => ({
  session: s.id,
  prompt: null,
  addDirs: [],
  cwd,
  system: systemPrompt(roleOf(s), getState().p.settings),
});

/** How long getting a conversation ready may take before it counts as failed. */
export const PREPARE_MS = 20_000;

/** `work`, or an error once it has taken PREPARE_MS: an opening that waits for ever would say nothing. */
function inTime<T>(work: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, fail) => {
    timer = setTimeout(() => {
      logStuck(`${what}: not ready after ${PREPARE_MS} ms`);
      fail(new Error("getting it ready took too long. Try again."));
    }, PREPARE_MS);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/**
 * Get a conversation ready to run in the app's terminal: the plan's first,
 * a fresh start from the memory, a task Claude for a subtask in a workspace,
 * or an earlier one to resume. The sessions list is updated now; the
 * terminal starts it.
 */
export const prepareInApp = (id: string, what: ToPrepare): Promise<InAppLaunch> =>
  inTime(prepare(id, what), `plan ${id}: ${"resume" in what ? `resuming ${what.resume}` : "starting a conversation"}`);

type ToPrepare =
  | { start: "first" | "fresh" }
  | { resume: string }
  | { task: string; folder: string; repos: RepoCheck[]; request?: string };

async function prepare(id: string, what: ToPrepare): Promise<InAppLaunch> {
  await writeAppFiles(id);
  const story = parseStoryFile(await storeRead(storyPath(id, "story.json")).catch(() => null));
  const now = new Date().toISOString();
  const { settings } = getState().p;
  if ("resume" in what) {
    const found = (await readSessions(id)).find((x) => x.id === what.resume);
    const cwd = found?.cwd ?? null;
    // A task Claude in its own folder reads the checkouts; one from before then ran in the workspace that holds them.
    const inOwnFolder = found?.kind === "task" && !!cwd && cwd.startsWith(`${await storeDir()}/tasks/`);
    const repos = inOwnFolder && found?.node ? await taskRepoChecks(id, story, found.node) : null;
    await writeSessions(id, (s) =>
      s.map((x) => (x.id === what.resume ? { ...x, lastOpenedAt: now, ...(repos && { checkouts: repos }) } : x)),
    );
    const addDirs = !cwd ? await readableDirs(story) : repos ? await checkouts(repos, story) : [];
    return { session: what.resume, prompt: null, addDirs, cwd, system: systemPrompt(roleOf(found), settings) };
  }
  const session = crypto.randomUUID();
  if ("task" in what) {
    // No first message from Koda: its briefing and its work (spec, folder, checkouts) come from Koda's hooks,
    // and it waits for the user. Started with a request, that's its first message, alone.
    await writeSessions(id, (s) => [
      ...s,
      {
        id: session,
        startedAt: now,
        lastOpenedAt: now,
        kind: "task",
        node: what.task,
        cwd: what.folder,
        checkouts: what.repos,
      },
    ]);
    return {
      session,
      prompt: what.request ?? null,
      addDirs: await checkouts(what.repos, story),
      cwd: what.folder,
      system: systemPrompt("task", settings),
    };
  }
  await writeSessions(id, (s) => [...s, { id: session, startedAt: now, lastOpenedAt: now, kind: what.start }]);
  // A planner gets no first message: it waits for the user, with its briefing and the overview from Koda's hooks.
  return {
    session,
    prompt: null,
    addDirs: await readableDirs(story),
    cwd: null,
    system: systemPrompt("planner", settings),
  };
}

// --- the drawer -------------------------------------------------------------------

/** What a plan's drawer shows: which conversation, and whether it's collapsed. */
export interface DrawerState {
  launch: InAppLaunch | null;
  /** The conversation shown has exited. */
  ended: boolean;
  /** Koda stopped it, and why: the drawer says so instead of showing its terminal, which would start it. */
  stopped?: StopReason;
  /** With no `launch`: the card I went to that has no conversation yet (a subtask's, or PLANNER). */
  card?: string;
  /** With no `launch`: what I asked for couldn't be opened, why, and how to try again. */
  failed?: { error: string; again: () => void };
  /** Collapsed to a strip (⌘B). */
  hidden: boolean;
}

const NO_DRAWER: DrawerState = { launch: null, ended: false, hidden: false };

/** A drawer's state after a change; a plan's first change starts from an empty drawer. */
export const changedDrawer = (prev: DrawerState | undefined, change: Partial<DrawerState>): DrawerState => ({
  ...NO_DRAWER,
  ...prev,
  ...change,
});

export const drawerState = (id: string): DrawerState => getState().r.planDrawer[id] ?? NO_DRAWER;

export function setDrawer(id: string, change: Partial<DrawerState>) {
  setRuntime((r) => ({ ...r, planDrawer: { ...r.planDrawer, [id]: changedDrawer(r.planDrawer[id], change) } }));
}

/** Show a conversation in the plan's drawer, starting or attaching to it. */
export const showConversation = (id: string, launch: InAppLaunch) =>
  setDrawer(id, { launch, ended: false, stopped: undefined, card: undefined, failed: undefined, hidden: false });

/** The drawer's conversation couldn't be opened: a toast and the drawer say why, rather than leaving what was there. */
export function showFailed(id: string, e: unknown, again: () => void, card?: string) {
  const error = `Couldn't open Claude Code: ${e instanceof Error ? e.message : String(e)}`;
  toast(error, "error");
  setDrawer(id, { launch: null, ended: false, stopped: undefined, card, failed: { error, again } });
}

/** What each plan's drawer was last asked to show: a card (a subtask's, or PLANNER), or a conversation. */
const wanted = new Map<string, string>();

/**
 * Ask for a card or conversation in the plan's drawer. Getting one ready takes a moment, and I may go to another
 * meanwhile: returns whether this is still the one to show.
 */
export function wantInDrawer(id: string, what: string): () => boolean {
  wanted.set(id, what);
  return () => wanted.get(id) === what;
}

/** Put the drawer on a card without a conversation: it offers to start one. A closed drawer stays closed. */
export function showEmptyCard(id: string, card: string) {
  wantInDrawer(id, card);
  setDrawer(id, { launch: null, ended: false, stopped: undefined, card, failed: undefined });
}

/** Start or resume a conversation in the plan's drawer; a toast and the drawer say why it couldn't. */
export async function openInDrawer(id: string, what: ToPrepare) {
  const still = wantInDrawer(id, "resume" in what ? what.resume : PLANNER);
  try {
    const launch = await prepareInApp(id, what);
    if (still()) showConversation(id, launch);
  } catch (e) {
    if (still()) showFailed(id, e, () => void openInDrawer(id, what));
    else toast(`Couldn't open Claude Code: ${e instanceof Error ? e.message : String(e)}`, "error");
  }
}

/**
 * How long a conversation lasted, from its start to when it was last opened (its end isn't recorded): "12 – 13 Dec",
 * or "13 Dec, 22:56" within a day.
 */
export function conversationDates(s: Pick<Session, "startedAt" | "lastOpenedAt">, now = new Date()): string {
  const from = dayOf(s.startedAt, now);
  const to = dayOf(s.lastOpenedAt, now);
  if (from === to) return `${from}, ${timeOf(s.startedAt)}`;
  const [day, ...month] = from.split(" ");
  return `${month.length && to.endsWith(` ${month.join(" ")}`) ? day : from} – ${to === "Today" ? "today" : to}`;
}

/** "Conversation 3 · fresh start", or for a task Claude, its subtask: "Invoice drawer · 2". */
export function sessionName(s: Session, loaded: LoadedStory) {
  const ordered = [...loaded.sessions].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  if (s.kind === "task") {
    const title = loaded.graph.nodes.find((n) => n.id === s.node)?.title ?? "A subtask";
    const mine = ordered.filter((x) => x.kind === "task" && x.node === s.node);
    return mine.length > 1 ? `${title} · ${mine.findIndex((x) => x.id === s.id) + 1}` : title;
  }
  const n = ordered.filter((x) => x.kind !== "task").findIndex((x) => x.id === s.id) + 1;
  return `Conversation ${n}${s.kind === "fresh" ? " · fresh start" : ""}`;
}

/** The plan's own conversations (not task Claudes'), latest first. */
export const plannerSessions = (sessions: Session[]) =>
  sessions.filter((s) => s.kind !== "task").sort((a, b) => b.lastOpenedAt.localeCompare(a.lastOpenedAt));

/** A subtask's latest task conversation. */
export const latestTask = (sessions: Session[], node: string): Session | undefined =>
  sessions
    .filter((s) => s.kind === "task" && s.node === node)
    .sort((a, b) => b.lastOpenedAt.localeCompare(a.lastOpenedAt))[0];

/**
 * The conversation an open drawer switches to when a card is shown: a
 * subtask's latest, or for PLANNER, the plan's own. None when the drawer is
 * closed, already on it (for PLANNER, on any of the plan's own) unless it has exited, or it has none.
 */
export function drawerSwitch(sessions: Session[], node: string, drawer: DrawerState): Session | null {
  const its = node === PLANNER ? plannerSessions(sessions) : [latestTask(sessions, node)];
  const latest = its[0];
  const on = drawer.ended ? undefined : drawer.launch?.session;
  return !latest || drawer.hidden || its.some((s) => s?.id === on) ? null : latest;
}

/** The plan's own conversation running in the drawer, if one is (not a task Claude's). */
export function runningPlanner(sessions: Session[], drawer: DrawerState): Session | null {
  if (!drawer.launch || drawer.ended) return null;
  return plannerSessions(sessions).find((s) => s.id === drawer.launch!.session) ?? null;
}

/**
 * The planner in the drawer: the conversation that's showing, else one with
 * something for me (waiting, an error, or a reply I haven't seen), else one that's
 * running, else the latest. A plan without one starts its first.
 */
export async function openPlanner(id: string) {
  const still = wantInDrawer(id, PLANNER);
  const loaded = getState().r.storyFiles[id];
  const mine = plannerSessions(loaded?.sessions ?? []);
  if (runningPlanner(mine, drawerState(id))) return setDrawer(id, { hidden: false });
  const running = await ptyRunning().catch(() => [] as string[]);
  if (!still()) return;
  const pick =
    (loaded && mine.find((s) => wantsMe(sessionState(loaded, s.id)))) ??
    mine.find((s) => running.includes(s.id)) ??
    mine[0];
  if (pick && running.includes(pick.id)) {
    showConversation(id, attachLaunch(pick));
  } else {
    await openInDrawer(id, pick ? { resume: pick.id } : { start: "first" });
  }
}

// --- working on a subtask ------------------------------------------------------------

/** The folder a path is in. */
const parentOf = (path: string) => path.replace(/\/+$/, "").replace(/\/[^/]*$/, "") || "/";

/** The deepest folder that holds all of these folders. */
export function commonParent(paths: string[]): string {
  const parts = paths.map((p) => parentOf(p).split("/"));
  if (!parts.length) return "/";
  const out: string[] = [];
  for (let i = 0; i < parts[0].length; i++) {
    if (parts.every((p) => p[i] === parts[0][i])) out.push(parts[0][i]);
    else break;
  }
  return out.join("/") || "/";
}

/** The repos a subtask touches: its PRs', then the plan's. */
export function taskRepos(story: StoryFile, node: GraphNode): string[] {
  const steps = (node.steps ?? []).flatMap((s) => (s.repo ? [s.repo] : []));
  return [...new Set([...node.prs.map((p) => p.repo), ...steps, ...(story.repos ?? [])])];
}

/**
 * Where a plan's task Claudes run: the one set for the plan, or the folder
 * that holds its repos' clones (like starting Claude in ~/code/acme).
 */
export async function defaultWorkspace(story: StoryFile): Promise<string> {
  if (story.workspace) return story.workspace;
  const { settings } = getState().p;
  const found = await Promise.all(
    (story.repos ?? []).map((slug) => findClone(slug, settings.codeFolder).catch(() => null)),
  );
  const paths = found.filter((c): c is NonNullable<typeof c> => !!c).map((c) => c.path);
  return paths.length ? commonParent(paths) : expandHome(settings.codeFolder || SUGGESTED_CODE_FOLDER);
}

/** A repo of a task, and its checkout. Its branch and changes are read fresh by `koda prime`'s work hook. */
export interface RepoCheck {
  repo: string;
  /** Its clone, when there is one. */
  path: string | null;
}

/** Each repo's clone: inside the workspace, else where clones are looked for. */
export async function checkRepos(workspace: string, repos: string[]): Promise<RepoCheck[]> {
  const { settings } = getState().p;
  return Promise.all(
    repos.map(async (repo): Promise<RepoCheck> => {
      const name = repo.split("/")[1];
      const inside = `${workspace.replace(/\/+$/, "")}/${name}`;
      const path = (await pathExists(`${inside}/.git`).catch(() => false))
        ? inside
        : ((await findClone(repo, settings.codeFolder).catch(() => null))?.path ?? null);
      return { repo, path };
    }),
  );
}

// --- handing over before a task --------------------------------------------------------

/**
 * Start a task Claude for a subtask straight away, in its own folder, and
 * show it in the plan's drawer. Koda's hooks brief it (the plan's memory, its
 * subtask, its spec and checkouts), so there's nothing to hand over first: it
 * waits for the user, or starts on `request` when there is one. If I went to
 * another card meanwhile, one without a request isn't shown: it starts when I
 * come back to its card.
 */
export async function startTask(id: string, nodeId: string, request?: string): Promise<void> {
  const still = wantInDrawer(id, nodeId);
  // First, not once it's ready: I may be in another plan by then.
  setRuntime((r) => ({ ...r, activeTab: `story:${id}` }));
  const launch = await prepareTask(id, nodeId, request);
  if (request || still()) showConversation(id, launch);
}

const prepareTask = (id: string, nodeId: string, request?: string) =>
  inTime(readyTask(id, nodeId, request), `plan ${id}: starting ${nodeId}'s Claude`);

async function readyTask(id: string, nodeId: string, request?: string): Promise<InAppLaunch> {
  // `koda subtask add` then `koda send`: a read under way may have begun before the subtask was there.
  await refreshStoryAnew(id);
  const loaded = getState().r.storyFiles[id];
  const node = loaded?.graph.nodes.find((n) => n.id === nodeId);
  if (!loaded || !node) throw new Error(`The plan has no subtask "${nodeId}".`);
  const workspace = await defaultWorkspace(loaded.story);
  const repos = await checkRepos(workspace, taskRepos(loaded.story, node));
  return prepareInApp(id, { task: nodeId, folder: await taskFolder(id, nodeId), repos, request });
}

/**
 * A task Claude's own folder, where it makes its worktrees: `<data>/tasks/<plan>/<subtask>`, under Koda's
 * folder (which Claude Code trusts once for all). The app makes it when the Claude starts.
 */
export const taskFolder = async (id: string, nodeId: string) => `${await storeDir()}/tasks/${id}/${nodeId}`;

/** The checkouts a task Claude reads: its repos' clones, else where clones are looked for. */
async function checkouts(repos: RepoCheck[], story: StoryFile): Promise<string[]> {
  const paths = [...new Set(repos.flatMap((r) => (r.path ? [r.path] : [])))];
  return paths.length ? paths : readableDirs(story);
}

async function taskRepoChecks(id: string, story: StoryFile, nodeId: string): Promise<RepoCheck[]> {
  const node = getState().r.storyFiles[id]?.graph.nodes.find((n) => n.id === nodeId);
  const repos = node ? taskRepos(story, node) : (story.repos ?? []);
  return checkRepos(await defaultWorkspace(story), repos);
}

// --- messages from `koda send` ----------------------------------------------------------

/**
 * Start a plan's Claude that isn't running, with a message another Claude
 * sent it (`koda send`, when its inbox didn't answer): resume `session` with
 * the message as its next turn, or, for a subtask without one, a new task
 * Claude with the message as its task. It runs in the background, in the
 * app's terminal, and shows in the drawer when that's where it was.
 * Returns the session.
 */
export async function startWithMessage(
  id: string,
  to: { session: string } | { node: string },
  message: string,
): Promise<string> {
  let launch: InAppLaunch;
  if ("session" in to) {
    const running = await ptyRunning().catch(() => [] as string[]);
    if (running.includes(to.session)) {
      throw new Error(
        "That Claude is running, but started before Koda could pass it messages. Ask the user to tell it, or to restart it.",
      );
    }
    launch = { ...(await prepareInApp(id, { resume: to.session })), prompt: message, resume: true };
  } else {
    launch = await prepareTask(id, to.node, message);
  }
  const drawer = drawerState(id);
  // Also when it's on this subtask's card, which had no conversation until now.
  const its = drawer.launch ? drawer.launch.session === launch.session : "node" in to && drawer.card === to.node;
  if (its && !drawer.hidden && getState().r.activeTab === `story:${id}`) {
    showConversation(id, launch);
  } else {
    // The drawer attaches to it when it's opened, and sizes it then.
    await ptyStoryClaude({ story: id, ...launch, cols: 120, rows: 40 }, () => {});
    // Without the message: the drawer would give it again, should it have to start it.
    if (its) {
      const shown = { ...launch, prompt: null, resume: false };
      setDrawer(id, { launch: shown, ended: false, stopped: undefined, card: undefined, failed: undefined });
    }
  }
  return launch.session;
}

// --- PRs and tickets --------------------------------------------------------------

export type PrDot =
  /** Planned, not opened yet. */
  | { kind: "planned" }
  /** Opened, but its state hasn't loaded (or GitHub doesn't show it). */
  | { kind: "unknown"; key: string }
  | {
      kind: "draft" | "review" | "approved" | "merged" | "closed";
      key: string;
      title: string;
      url: string;
      /** CI is failing on an open PR. */
      ciFailing: boolean;
      /** When the app follows the PR: its threads and reviews. */
      pr?: PrSnapshot;
    };

const CI_FAILING = ["FAILURE", "ERROR"];

/**
 * A planned PR's state: from the PRs the app follows when it's one of them
 * (they carry threads), otherwise from the story's own lookup.
 */
export function prDot(
  pr: PlannedPr,
  snapshots: Record<string, PrSnapshot>,
  states: Record<string, PrState> = {},
): PrDot {
  if (!pr.number) return { kind: "planned" };
  const [owner, repo] = pr.repo.split("/");
  const key = prKey(owner, repo, pr.number);
  const snap = snapshots[key];
  if (snap) {
    const approved =
      snap.reviewDecision === "APPROVED" || (!snap.reviewDecision && snap.opinions.some((o) => o.state === "APPROVED"));
    return {
      kind: snap.isDraft ? "draft" : approved ? "approved" : "review",
      key,
      title: snap.title,
      url: snap.url,
      ciFailing: CI_FAILING.includes(snap.ciState ?? ""),
      pr: snap,
    };
  }
  const st = states[key];
  if (!st) return { kind: "unknown", key };
  const kind =
    st.state === "MERGED"
      ? "merged"
      : st.state === "CLOSED"
        ? "closed"
        : st.isDraft
          ? "draft"
          : st.approved
            ? "approved"
            : "review";
  return {
    kind,
    key,
    title: st.title,
    url: st.url,
    ciFailing: st.state === "OPEN" && CI_FAILING.includes(st.ciState ?? ""),
  };
}

export const DOT_LABEL: Record<PrDot["kind"], string> = {
  planned: "planned",
  unknown: "opened",
  draft: "draft",
  review: "in review",
  approved: "approved",
  merged: "merged",
  closed: "closed without merging",
};

/** When each PR's state was looked up, so open ones are looked up again after a while. */
const statesFetchedAt = new Map<string, number>();
let statesInFlight = false;

/**
 * Look up the story's PRs that the app doesn't follow: merged, closed, or
 * someone else's. Merged and closed are final; open ones are looked up again
 * after `maxAgeMs`.
 */
export async function refreshStoryPrs(graph: Graph, maxAgeMs: number) {
  if (statesInFlight) return;
  const { p, r } = getState();
  const followed = { ...p.prs, ...p.myPrs };
  const now = Date.now();
  const refs = new Map<string, { owner: string; repo: string; number: number }>();
  for (const node of graph.nodes) {
    for (const pr of node.prs) {
      if (!pr.number) continue;
      const [owner, repo] = pr.repo.split("/");
      const key = prKey(owner, repo, pr.number);
      if (followed[key] || refs.has(key)) continue;
      const known = r.storyPrs[key];
      if (known && known.state !== "OPEN") continue;
      if (now - (statesFetchedAt.get(key) ?? 0) < maxAgeMs) continue;
      refs.set(key, { owner, repo, number: pr.number });
    }
  }
  if (!refs.size) return;
  statesInFlight = true;
  try {
    const found = await fetchPrStates([...refs.values()]);
    for (const key of refs.keys()) statesFetchedAt.set(key, now);
    setRuntime((rt) => ({ ...rt, storyPrs: { ...rt.storyPrs, ...Object.fromEntries(found.map((s) => [s.key, s])) } }));
  } catch {
    // Offline or rate limited: the dots stay as they were, and the next look tries again.
  } finally {
    statesInFlight = false;
  }
}

// --- the journal's view of GitHub -----------------------------------------------

/**
 * A plan's numbered PRs in the words of the journal (open, approved, changes
 * requested, merged, closed), from what the app knows: the PRs it follows
 * first, as prDot does, then the plan's own lookup. Unknown ones are left out.
 * With the rest the koda CLI shows (draft, review decision, CI, unresolved
 * threads, mergeable) and when it was fetched: followed PRs at the last poll
 * (`polledAt`), looked-up ones when they were looked up (`lookedUp`, ms).
 */
export function journalPrStates(
  graph: Graph,
  snapshots: Record<string, PrSnapshot>,
  states: Record<string, PrState>,
  fetched: { polledAt?: string | null; lookedUp?: Map<string, number> } = {},
): PrSeen[] {
  const out: PrSeen[] = [];
  for (const node of graph.nodes) {
    for (const pr of node.prs) {
      if (!pr.number) continue;
      const [owner, repo] = pr.repo.split("/");
      const key = prKey(owner, repo, pr.number);
      const snap = snapshots[key];
      const st = states[key];
      let state: PrSeen["state"] | null = null;
      let title = pr.title;
      let more: Partial<PrSeen> = {};
      if (snap) {
        title = snap.title;
        more = {
          draft: snap.isDraft,
          reviewDecision: snap.reviewDecision ?? null,
          ci: snap.ciState ?? null,
          mergeable: snap.mergeable ?? null,
          head: snap.headSha,
          ...(snap.threads ? { unresolved: snap.threads.filter((t) => !t.isResolved).length } : {}),
          ...(fetched.polledAt ? { fetchedAt: fetched.polledAt } : {}),
        };
        const approved =
          snap.reviewDecision === "APPROVED" ||
          (!snap.reviewDecision && snap.opinions.some((o) => o.state === "APPROVED"));
        state =
          snap.state === "MERGED"
            ? "merged"
            : snap.state === "CLOSED"
              ? "closed"
              : snap.reviewDecision === "CHANGES_REQUESTED"
                ? "changes_requested"
                : approved
                  ? "approved"
                  : "open";
      } else if (st) {
        title = st.title;
        const at = fetched.lookedUp?.get(key);
        more = {
          draft: st.isDraft,
          ci: st.ciState,
          head: st.headSha,
          ...(at ? { fetchedAt: new Date(at).toISOString() } : {}),
        };
        state =
          st.state === "MERGED"
            ? "merged"
            : st.state === "CLOSED"
              ? "closed"
              : st.changesRequested
                ? "changes_requested"
                : st.approved
                  ? "approved"
                  : "open";
      }
      if (state && !out.some((o) => o.repo === pr.repo && o.number === pr.number)) {
        out.push({ repo: pr.repo, number: pr.number, title, state, subtask: node.id, ...more });
      }
    }
  }
  return out;
}

/**
 * What each plan's journal was last given, so nothing is sent until something
 * changed: a state, or a fetch time (each poll, so the CLI's ages stay true).
 */
const githubSent = new Map<string, string>();

/**
 * Give every plan's journal its PRs' states after a GitHub check: it records
 * what changed since it last looked (approved, changes requested, merged…),
 * once, and keeps the whole state for the koda CLI.
 */
export async function recordPlanPrs(plans: { id: string; graph: Graph }[]) {
  const { p, r } = getState();
  const snapshots = { ...p.prs, ...p.myPrs };
  for (const plan of plans) {
    const prs = journalPrStates(plan.graph, snapshots, r.storyPrs, {
      polledAt: p.lastPollAt,
      lookedUp: statesFetchedAt,
    });
    if (!prs.length) continue;
    const text = JSON.stringify(prs);
    if (githubSent.get(plan.id) === text) continue;
    try {
      await storeRecordGithub(plan.id, prs);
      githubSent.set(plan.id, text);
    } catch {
      // The next check tries again.
    }
  }
}

// --- which plans own a PR ------------------------------------------------------

/** A plan's subtask that lists a PR. */
export interface PrOwner {
  story: string;
  plan: string;
  node: string;
  title: string;
}

/**
 * Which plans' subtasks list each PR, by key in lower case (a plan may spell
 * the repo differently from GitHub). Plans in the order given, subtasks in
 * graph order.
 */
export function prOwners(plans: { id: string; title: string; graph: Graph }[]): Record<string, PrOwner[]> {
  const out: Record<string, PrOwner[]> = {};
  for (const plan of plans) {
    for (const node of plan.graph.nodes) {
      for (const pr of node.prs) {
        const [owner, repo] = pr.repo.split("/");
        if (!pr.number || !owner || !repo) continue;
        const key = prKey(owner, repo, pr.number).toLowerCase();
        const list = (out[key] ??= []);
        if (!list.some((o) => o.story === plan.id && o.node === node.id)) {
          list.push({ story: plan.id, plan: plan.title, node: node.id, title: node.title });
        }
      }
    }
  }
  return out;
}

/**
 * The plan subtask a stack (bottom first) belongs to: the one that lists most
 * of its PRs, the top PR's on a tie. Null when no plan lists any.
 */
export function stackOwner(keys: string[], owners: Record<string, PrOwner[]>): PrOwner | null {
  const counts = new Map<string, { owner: PrOwner; n: number; top: number }>();
  keys.forEach((key, i) => {
    for (const o of owners[key.toLowerCase()] ?? []) {
      const id = `${o.story}\0${o.node}`;
      const c = counts.get(id) ?? { owner: o, n: 0, top: -1 };
      counts.set(id, { ...c, n: c.n + 1, top: i });
    }
  });
  const best = [...counts.values()].sort((a, b) => b.n - a.n || b.top - a.top)[0];
  return best?.owner ?? null;
}

/**
 * The plan subtask that gets one PR's findings: the one that lists the PR.
 * Several of them: stackOwner's rule, among those. None: the stack's owner.
 */
export function findingsOwner(key: string, stack: string[], owners: Record<string, PrOwner[]>): PrOwner | null {
  const own = owners[key.toLowerCase()] ?? [];
  if (!own.length) return stackOwner(stack, owners);
  const isOwn = (o: PrOwner) => own.some((x) => x.story === o.story && x.node === o.node);
  const among = Object.fromEntries(Object.entries(owners).map(([k, list]) => [k, list.filter(isOwn)]));
  return stackOwner(stack, among) ?? own[0];
}

let graphsInFlight = false;
const graphTexts = new Map<string, string | null>();

/**
 * Read the graphs of plans whose tab is closed (open ones stay loaded, once
 * read), so prOwners knows every plan. Only touches the store when a graph changed.
 */
export async function refreshPlanGraphs() {
  const { p, r } = getState();
  if (graphsInFlight || !p.settings.plansTab) return;
  graphsInFlight = true;
  try {
    const ids = Object.entries(p.stories)
      .filter(([id, e]) => !e.open || !r.storyFiles[id])
      .map(([id]) => id);
    const texts = await Promise.all(ids.map((id) => storeRead(storyPath(id, "graph.json")).catch(() => null)));
    const changed = ids.length !== graphTexts.size || ids.some((id, i) => graphTexts.get(id) !== texts[i]);
    if (!changed) return;
    graphTexts.clear();
    const graphs: Record<string, Graph> = {};
    ids.forEach((id, i) => {
      graphTexts.set(id, texts[i]);
      const parsed = texts[i] ? parseGraph(texts[i]) : null;
      if (parsed?.ok) graphs[id] = parsed.value;
    });
    setRuntime((r) => ({ ...r, planGraphs: graphs }));
  } finally {
    graphsInFlight = false;
  }
}

/** A node's PRs, grouped by repo in the order they first appear, each in stack order from the bottom. */
export function lanes(node: GraphNode): { repo: string; prs: PlannedPr[] }[] {
  const out: { repo: string; prs: PlannedPr[] }[] = [];
  for (const pr of node.prs) {
    const lane = out.find((l) => l.repo === pr.repo);
    if (lane) lane.prs.push(pr);
    else out.push({ repo: pr.repo, prs: [pr] });
  }
  return out;
}

/** PR states in the order a card names them: the ones still moving first. */
const WORK_KINDS: [PrDot["kind"], string, string][] = [
  ["review", "in review", "in review"],
  ["approved", "approved", "approved"],
  ["draft", "draft", "drafts"],
  ["unknown", "open", "open"],
  ["planned", "planned", "planned"],
  ["merged", "merged", "merged"],
  ["closed", "closed", "closed"],
];

/** A subtask's PRs in a few words, for its card: "2 in review · 1 planned". At most two kinds. */
export function workNote(dots: PrDot[]): string {
  return WORK_KINDS.flatMap(([kind, one, many]) => {
    const n = dots.filter((d) => d.kind === kind).length;
    return n ? [`${n} ${n === 1 ? one : many}`] : [];
  })
    .slice(0, 2)
    .join(" · ");
}

/** Something on a subtask that needs me, shown on its card whatever its status. */
export interface Badge {
  kind: "needs-you" | "error" | "ci" | "changes" | "comments" | "blocked" | "reply";
  label: string;
  /** The badge in a sentence, for its tooltip. */
  title: string;
}

/**
 * What needs me on a subtask, most pressing first: its Claude waiting or stopped on an error, CI
 * failing, changes requested, others' unresolved comments, blocked steps
 * (those that say what they wait on show it on the card instead), a reply I
 * haven't read.
 */
export function attention({
  claude,
  error,
  dots,
  steps,
  me,
}: {
  claude: SessionState | null;
  /** What stopped it, when `claude` is "error". */
  error?: string;
  dots: PrDot[];
  steps: Step[];
  me: string | undefined;
}): Badge[] {
  const out: Badge[] = [];
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  if (claude === "waiting") out.push({ kind: "needs-you", label: "Needs you", title: "Claude is waiting for you" });
  if (claude === "error") out.push({ kind: "error", label: "Error", title: stoppedText(error) });
  const failing = dots.filter((d) => "ciFailing" in d && d.ciFailing).length;
  if (failing) out.push({ kind: "ci", label: "CI failing", title: `CI is failing on ${plural(failing, "PR")}` });
  const snaps = dots.flatMap((d) => ("pr" in d && d.pr ? [d.pr] : []));
  if (snaps.some((pr) => pr.reviewDecision === "CHANGES_REQUESTED"))
    out.push({ kind: "changes", label: "Changes requested", title: "A reviewer asked for changes" });
  const comments = snaps.reduce(
    (n, pr) => n + (pr.threads ?? []).filter((t) => !t.isResolved && t.comments.at(-1)?.author.login !== me).length,
    0,
  );
  if (comments) out.push({ kind: "comments", label: `${comments}`, title: `${plural(comments, "comment")} to answer` });
  const blocked = steps.filter((s) => s.status === "blocked" && !s.blockedOn).length;
  if (blocked)
    out.push({ kind: "blocked", label: `${blocked} blocked`, title: `${plural(blocked, "step")} waiting on someone` });
  if (claude === "done")
    out.push({ kind: "reply", label: "New reply", title: "Claude replied: you haven't seen it yet" });
  return out;
}

/** A Jira ticket's page, on the site of the board in Settings. Null without one. */
export function ticketUrl(key: string): string | null {
  const board = jiraSprintUrl(getState().p.settings.jiraBoardUrl);
  if (!board || !/^[A-Z][A-Z0-9_]*-\d+$/.test(key)) return null;
  return `${new URL(board).origin}/browse/${key}`;
}

/**
 * "6 subtasks · 3 in review · 1 blocked · 9 PRs, 4 merged". With cards
 * selected (subtasks, and series by their `groupKey`), only what's in them:
 * "2 selected: 5 subtasks · 2 done · 4 PRs, 1 merged".
 */
export function graphSummary(
  graph: Graph,
  snapshots: Record<string, PrSnapshot> = {},
  states: Record<string, PrState> = {},
  selected: string[] = [],
): string {
  if (!graph.nodes.length) return "No subtasks yet";
  const of = groupOf(graph);
  const cardOf = (n: GraphNode) => {
    const group = of.get(n.id);
    return group ? groupKey(group.id) : n.id;
  };
  const nodes = selected.length ? graph.nodes.filter((n) => selected.includes(cardOf(n))) : graph.nodes;
  const n = nodes.length;
  const count = (s: NodeStatus) => nodes.filter((x) => x.status === s).length;
  const parts = [`${n} subtask${n === 1 ? "" : "s"}`];
  const labels: [NodeStatus, string][] = [
    ["done", "done"],
    ["in_review", "in review"],
    ["in_progress", "in progress"],
    ["blocked", "blocked"],
  ];
  for (const [s, label] of labels) if (count(s)) parts.push(`${count(s)} ${label}`);
  const prs = nodes.flatMap((x) => x.prs);
  if (prs.length) {
    const merged = prs.filter((pr) => prDot(pr, snapshots, states).kind === "merged").length;
    parts.push(`${prs.length} PR${prs.length === 1 ? "" : "s"}${merged ? `, ${merged} merged` : ""}`);
  }
  return `${selected.length ? `${selected.length} selected: ` : ""}${parts.join(" · ")}`;
}

export const STATUS_LABEL: Record<NodeStatus, string> = {
  todo: "To do",
  in_progress: "In progress",
  in_review: "In review",
  done: "Done",
  blocked: "Blocked",
};

// --- groups -----------------------------------------------------------------------

export const groupKey = (groupId: string) => `group:${groupId}`;

/** Which group each grouped node is in. */
export function groupOf(graph: Graph): Map<string, StoryGroup> {
  const out = new Map<string, StoryGroup>();
  for (const g of graph.groups ?? []) for (const n of g.nodes) out.set(n, g);
  return out;
}

/**
 * The arrows to draw: one that starts or ends at a grouped node goes to its
 * group instead, and arrows within a group (its order says those) are left out.
 * So are arrows that other arrows already imply (see withoutImplied). Ends are
 * node ids or `group:<id>`.
 */
export function visibleEdges(graph: Graph): Graph["edges"] {
  const of = groupOf(graph);
  const end = (n: string) => (of.has(n) ? groupKey(of.get(n)!.id) : n);
  const seen = new Set<string>();
  const out: Graph["edges"] = [];
  for (const e of graph.edges) {
    const from = end(e.from);
    const to = end(e.to);
    if (from === to || seen.has(`${from}->${to}`)) continue;
    seen.add(`${from}->${to}`);
    out.push({ from, to });
  }
  return withoutImplied(out);
}

/**
 * The arrows without those another path already implies: when A → B → C,
 * an arrow A → C says nothing more, and only crowds the graph. Each is
 * checked against the arrows still kept, so what leads where never changes,
 * cycles included.
 */
export function withoutImplied<E extends { from: string; to: string }>(edges: E[]): E[] {
  const kept = [...edges];
  for (const e of edges) {
    const others = kept.filter((k) => k !== e);
    // Is e.to reachable from e.from without e?
    const next = new Map<string, string[]>();
    for (const k of others) next.set(k.from, [...(next.get(k.from) ?? []), k.to]);
    const seen = new Set([e.from]);
    const todo = [e.from];
    let reached = false;
    while (todo.length && !reached) {
      for (const n of next.get(todo.pop()!) ?? []) {
        if (n === e.to) reached = true;
        else if (!seen.has(n)) {
          seen.add(n);
          todo.push(n);
        }
      }
    }
    if (reached) kept.splice(kept.indexOf(e), 1);
  }
  return kept;
}

// --- areas ------------------------------------------------------------------------

/**
 * Room around an area's cards, and above them for its title. The title sits
 * on the frame's top line, so the room is the same all round: what Tidy up's
 * layout leaves around a cluster.
 */
export const AREA_PAD = 24;
export const AREA_TITLE = 0;
/** Tidy up's room between cards in a column, and between columns of cards. */
const TIDY_GAP_Y = 16;
const TIDY_GAP_X = 48;
/** Left to right, an area and what's next to it need less room than two cards: one arrow crosses it. */
const TIDY_AREA_GAP_X = 24;

export interface AreaFrame extends Box {
  title: string;
  /** How deep it's nested: 0 for an area in no other. */
  depth: number;
  /** Every card inside it, nested areas' included, by flow id (`group:<id>` for a series). */
  cards: string[];
}

/**
 * Where each area's frame goes: around its cards (subtasks, series cards by
 * `group:<id>`) and the frames of areas inside it, with room for its title.
 * Outer areas come first, so inner ones draw over them. An area with no card
 * placed yet has no frame.
 */
export function areaFrames(areas: Area[], cards: Record<string, Box>): AreaFrame[] {
  const byId = new Map(areas.map((a) => [a.id, a]));
  const inside = new Set(areas.flatMap((a) => a.areas ?? []));
  const out: AreaFrame[] = [];
  const frame = (a: Area, depth: number, seen: Set<string>): AreaFrame | null => {
    if (seen.has(a.id)) return null;
    seen.add(a.id);
    const own = [...(a.nodes ?? []), ...(a.groups ?? []).map(groupKey)].filter((c) => cards[c]);
    const inner = (a.areas ?? [])
      .map((id) => byId.get(id))
      .filter((x): x is Area => !!x)
      .map((x) => frame(x, depth + 1, seen))
      .filter((x): x is AreaFrame => !!x);
    const boxes = [...own.map((c) => cards[c]), ...inner];
    if (!boxes.length) return null;
    const left = Math.min(...boxes.map((b) => b.x)) - AREA_PAD;
    const top = Math.min(...boxes.map((b) => b.y)) - AREA_PAD - AREA_TITLE;
    const right = Math.max(...boxes.map((b) => b.x + b.w)) + AREA_PAD;
    const bottom = Math.max(...boxes.map((b) => b.y + b.h)) + AREA_PAD;
    const f: AreaFrame = {
      id: a.id,
      title: a.title,
      depth,
      x: left,
      y: top,
      w: right - left,
      h: bottom - top,
      cards: [...own, ...inner.flatMap((x) => x.cards)],
    };
    out.push(f);
    return f;
  };
  for (const a of areas) if (!inside.has(a.id)) frame(a, 0, new Set());
  return out.sort((x, y) => x.depth - y.depth);
}

export type Member = { kind: "nodes" | "groups" | "areas"; id: string };

/** A card's flow id as an area member: a series card is `group:<id>`. */
export const memberOfCard = (card: string): Member =>
  card.startsWith("group:") ? { kind: "groups", id: card.slice("group:".length) } : { kind: "nodes", id: card };

/** The area each member is directly in. */
export function areaParents(areas: Area[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const a of areas)
    for (const kind of ["nodes", "groups", "areas"] as const)
      for (const m of a[kind] ?? []) out.set(`${kind}:${m}`, a.id);
  return out;
}

/** An area as an end of an arrow. */
export const areaKey = (areaId: string) => `area:${areaId}`;

/**
 * The arrows as drawn, once areas own the arrows that cross their border:
 * between cards in the same area they stay as they are, but an end outside
 * an area attaches to the outermost area that holds the other end and not
 * it. Arrows that then join the same two ends are drawn once, with how many
 * they stand for. Only areas in `framed` (drawn on the graph) take arrows.
 * Ends are flow ids: cards, `group:<id>`, `area:<id>`, or the Planner.
 */
export function areaEdges(
  edges: Graph["edges"],
  areas: Area[],
  framed: Set<string>,
): (Graph["edges"][number] & { links: number })[] {
  const parents = areaParents(areas);
  // A card's areas, innermost first.
  const chain = (card: string): string[] => {
    const out: string[] = [];
    const m = memberOfCard(card);
    let at = parents.get(`${m.kind}:${m.id}`);
    while (at && !out.includes(at)) {
      out.push(at);
      at = parents.get(`areas:${at}`);
    }
    return out.filter((a) => framed.has(a));
  };
  // The outermost of `mine` that `theirs` isn't in, else the card itself.
  const end = (card: string, mine: string[], theirs: string[]) => {
    const own = mine.filter((a) => !theirs.includes(a));
    return own.length ? areaKey(own[own.length - 1]) : card;
  };
  const out = new Map<string, Graph["edges"][number] & { links: number }>();
  for (const e of edges) {
    const from = chain(e.from);
    const to = chain(e.to);
    const a = end(e.from, from, to);
    const b = end(e.to, to, from);
    const key = `${a}->${b}`;
    const seen = out.get(key);
    if (seen) seen.links++;
    else out.set(key, { from: a, to: b, links: 1 });
  }
  return [...out.values()];
}

/** Every card in each area, nested ones' included, by flow id. */
function areaCards(areas: Area[]): Map<string, Set<string>> {
  const byId = new Map(areas.map((a) => [a.id, a]));
  const out = new Map<string, Set<string>>();
  const of = (id: string, seen: Set<string>): Set<string> => {
    const known = out.get(id);
    if (known) return known;
    const a = byId.get(id);
    const cards = new Set<string>([...(a?.nodes ?? []), ...(a?.groups ?? []).map(groupKey)]);
    if (a && !seen.has(id)) {
      seen.add(id);
      for (const inner of a.areas ?? []) for (const c of of(inner, seen)) cards.add(c);
    }
    out.set(id, cards);
    return cards;
  };
  for (const a of areas) of(a.id, new Set());
  return out;
}

/**
 * A new area around these cards (flow ids). An area whose cards are all
 * among them comes in whole, so areas nest. The new area goes inside the
 * deepest area that already holds all of it; its members leave the areas
 * they were directly in.
 */
export function withArea(graph: Graph, cards: string[], title: string, areaId: string): Graph {
  const areas = graph.areas ?? [];
  const picked = new Set(cards);
  const parents = areaParents(areas);
  const inArea = areaCards(areas);
  const whole = new Set(
    areas.filter((a) => [...inArea.get(a.id)!].every((c) => picked.has(c)) && inArea.get(a.id)!.size).map((a) => a.id),
  );
  // Only the outermost of those: an area inside a whole one comes with it.
  const outermost = [...whole].filter((id) => {
    for (let p = parents.get(`areas:${id}`); p; p = parents.get(`areas:${p}`)) if (whole.has(p)) return false;
    return true;
  });
  const covered = new Set(outermost.flatMap((id) => [...inArea.get(id)!]));
  const members: Member[] = [
    ...outermost.map((id) => ({ kind: "areas" as const, id })),
    ...cards.filter((c) => !covered.has(c)).map(memberOfCard),
  ];
  if (!members.length) return graph;
  // The deepest area every member is already inside.
  const chain = (m: Member) => {
    const out: string[] = [];
    for (let p = parents.get(`${m.kind}:${m.id}`); p; p = parents.get(`areas:${p}`)) out.push(p);
    return out;
  };
  const chains = members.map(chain);
  const home = chains[0].find((p) => chains.every((c) => c.includes(p)));
  const leaving = new Set(members.map((m) => `${m.kind}:${m.id}`));
  const next = areas.map((a) =>
    withLists(a, {
      nodes: (a.nodes ?? []).filter((n) => !leaving.has(`nodes:${n}`)),
      groups: (a.groups ?? []).filter((n) => !leaving.has(`groups:${n}`)),
      areas: [...(a.areas ?? []).filter((n) => !leaving.has(`areas:${n}`)), ...(a.id === home ? [areaId] : [])],
    }),
  );
  const pick = (kind: Member["kind"]) => members.filter((m) => m.kind === kind).map((m) => m.id);
  return {
    ...graph,
    areas: [
      ...next,
      withLists({ id: areaId, title }, { nodes: pick("nodes"), groups: pick("groups"), areas: pick("areas") }),
    ],
  };
}

/** Take an area away; what was in it goes to the area it was in, if any. */
export function withoutArea(graph: Graph, areaId: string): Graph {
  const areas = graph.areas ?? [];
  const gone = areas.find((a) => a.id === areaId);
  if (!gone) return graph;
  const home = areaParents(areas).get(`areas:${areaId}`);
  const rest = areas
    .filter((a) => a.id !== areaId)
    .map((a) =>
      a.id === home
        ? withLists(a, {
            nodes: [...(a.nodes ?? []), ...(gone.nodes ?? [])],
            groups: [...(a.groups ?? []), ...(gone.groups ?? [])],
            areas: [...(a.areas ?? []).filter((x) => x !== areaId), ...(gone.areas ?? [])],
          })
        : a,
    );
  return { ...graph, areas: rest.length ? rest : undefined };
}

/** Make an area around the selected cards; its id, to rename it straight away. */
export async function makeArea(id: string, cards: string[], title: string): Promise<string | null> {
  let areaId = "";
  const ok = await changeGraph(id, (g) => {
    const taken = new Set((g.areas ?? []).map((a) => a.id));
    const base = slug(title) || "area";
    areaId = base;
    for (let i = 2; taken.has(areaId); i++) areaId = `${base}-${i}`;
    return withArea(g, cards, title.trim(), areaId);
  });
  return ok ? areaId : null;
}

export const removeArea = (id: string, areaId: string) => changeGraph(id, (g) => withoutArea(g, areaId));

export const renameArea = (id: string, areaId: string, title: string) =>
  changeGraph(id, (g) => ({
    ...g,
    areas: (g.areas ?? []).map((a) => (a.id === areaId ? { ...a, title: title.trim() } : a)),
  }));

/**
 * Where work starts: the cards (subtasks on their own, and groups) that no
 * arrow leads into. The Planner card points to them.
 */
export function startCards(graph: Graph): string[] {
  const of = groupOf(graph);
  const targets = new Set(visibleEdges(graph).map((e) => e.to));
  return [
    ...graph.nodes.filter((n) => !of.has(n.id)).map((n) => n.id),
    ...(graph.groups ?? []).filter((g) => g.nodes.length).map((g) => groupKey(g.id)),
  ].filter((c) => !targets.has(c));
}

/**
 * Put subtasks in the order they're done: by the arrows between them, and
 * where those don't say, by where they sit (left to right, then top down).
 */
export function seriesOrder(ids: string[], edges: Graph["edges"], positions: Record<string, Point>): string[] {
  const members = new Set(ids);
  const inner = edges.filter((e) => members.has(e.from) && members.has(e.to));
  const waiting = new Map(ids.map((id) => [id, inner.filter((e) => e.to === id).length]));
  const at = (id: string) => positions[id] ?? { x: 0, y: 0 };
  const byPlace = (a: string, b: string) => at(a).x - at(b).x || at(a).y - at(b).y;
  const out: string[] = [];
  while (out.length < ids.length) {
    const ready = ids.filter((id) => !out.includes(id) && waiting.get(id) === 0).sort(byPlace);
    // A cycle: take whatever is furthest left.
    const next = ready[0] ?? ids.filter((id) => !out.includes(id)).sort(byPlace)[0];
    out.push(next);
    for (const e of inner) if (e.from === next) waiting.set(e.to, (waiting.get(e.to) ?? 1) - 1);
  }
  return out;
}

/**
 * Change graph.json from what's on disk now, since Claude writes it too.
 * Refused while the file doesn't read, so nothing of Claude's is lost.
 */
async function changeGraph(id: string, fn: (g: Graph) => Graph): Promise<boolean> {
  for (;;) {
    let text = await storeRead(storyPath(id, "graph.json"));
    // Specs still in graph.json move to spec.md first, so writing it doesn't lose them.
    if (text && hasSpecKey(text)) {
      await migratePlan(id);
      text = await storeRead(storyPath(id, "graph.json"));
    }
    const parsed = text ? parseGraph(text) : ({ ok: true, value: EMPTY_GRAPH } as const);
    if (!parsed.ok) {
      toast(`graph.json has an error, so it wasn't changed: ${parsed.error}`, "error");
      return false;
    }
    // Read back: what's left empty goes, and a change that breaks the graph isn't written.
    const next = parseGraph(json(fn(parsed.value)));
    if (!next.ok) {
      toast(`That would break the graph, so it wasn't changed: ${next.error}`, "error");
      return false;
    }
    try {
      // Through Koda's plan code, so the journal records what the user changed. False: Claude changed it
      // since it was read, so make the change again, to what it says now.
      if (await storeChangeGraph(id, text, json(next.value))) break;
    } catch (e) {
      toast(`graph.json wasn't changed: ${e instanceof Error ? e.message : String(e)}`, "error");
      return false;
    }
  }
  await refreshStory(id);
  return true;
}

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40) || "group";

/** Group subtasks as a series, in the order they're done, placed where the first of them was. */
export async function groupNodes(id: string, nodeIds: string[], title: string): Promise<string | null> {
  const loaded = getState().r.storyFiles[id];
  if (!loaded || nodeIds.length < 2) return null;
  const positions = placeNodes(loaded.graph, loaded.layout.positions);
  let groupId = "";
  const ok = await changeGraph(id, (g) => {
    const taken = new Set((g.groups ?? []).map((x) => x.id));
    const base = slug(title);
    groupId = base;
    for (let i = 2; taken.has(groupId); i++) groupId = `${base}-${i}`;
    const order = seriesOrder(
      nodeIds.filter((n) => g.nodes.some((x) => x.id === n)),
      g.edges,
      positions,
    );
    // A subtask moves out of any group it was in.
    const rest = (g.groups ?? [])
      .map((x) => ({ ...x, nodes: x.nodes.filter((n) => !order.includes(n)) }))
      .filter((x) => x.nodes.length);
    // Its subtasks leave their areas: the group goes where the first of them was.
    const home = (g.areas ?? []).find((a) => a.nodes?.includes(order[0]))?.id;
    const areas = (g.areas ?? []).map((a) => {
      const nodes = (a.nodes ?? []).filter((n) => !order.includes(n));
      const groups = a.id === home ? [...(a.groups ?? []), groupId] : a.groups;
      return withLists(a, { nodes, groups });
    });
    return {
      ...g,
      groups: [...rest, { id: groupId, title: title.trim(), nodes: order }],
      areas: areas.length ? areas : undefined,
    };
  });
  if (!ok) return null;
  const xs = nodeIds.map((n) => positions[n]).filter(Boolean);
  const current = getState().r.storyFiles[id]?.layout ?? loaded.layout;
  await saveLayout(id, {
    ...current,
    positions: {
      ...current.positions,
      [groupKey(groupId)]: { x: Math.min(...xs.map((p) => p.x)), y: Math.min(...xs.map((p) => p.y)) },
    },
  });
  return groupId;
}

/** Back to separate cards, where they were before, in the group's area if it was in one. */
export const ungroup = (id: string, groupId: string) =>
  changeGraph(id, (g) => {
    const members = g.groups?.find((x) => x.id === groupId)?.nodes ?? [];
    const groups = (g.groups ?? []).filter((x) => x.id !== groupId);
    const areas = (g.areas ?? []).map((a) =>
      a.groups?.includes(groupId)
        ? withLists(a, { nodes: [...(a.nodes ?? []), ...members], groups: a.groups.filter((x) => x !== groupId) })
        : a,
    );
    return { ...g, groups: groups.length ? groups : undefined, areas: areas.length ? areas : undefined };
  });

/** An area with some of its lists replaced, leaving out the empty ones as graph.json does. */
export function withLists(a: Area, lists: Partial<Pick<Area, "nodes" | "groups" | "areas">>): Area {
  const next = { ...a, ...lists };
  return {
    id: next.id,
    title: next.title,
    ...(next.nodes?.length ? { nodes: next.nodes } : {}),
    ...(next.groups?.length ? { groups: next.groups } : {}),
    ...(next.areas?.length ? { areas: next.areas } : {}),
  };
}

export const renameGroup = (id: string, groupId: string, title: string) =>
  changeGraph(id, (g) => ({
    ...g,
    groups: (g.groups ?? []).map((x) => (x.id === groupId ? { ...x, title: title.trim() } : x)),
  }));

export async function setDirection(id: string, groupId: string, direction: Direction) {
  const current = getState().r.storyFiles[id]?.layout;
  if (current) await saveLayout(id, { ...current, directions: { ...current.directions, [groupId]: direction } });
}

// --- arranging ------------------------------------------------------------------

export type Arrangement = "left" | "center" | "right" | "top" | "middle" | "bottom" | "distributeX" | "distributeY";

export interface Box {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * New positions for selected cards: lined up on an edge or centre, or spread
 * so the gaps between them are equal (the outermost two stay put).
 */
export function arrange(kind: Arrangement, boxes: Box[]): Record<string, Point> {
  const out: Record<string, Point> = {};
  if (boxes.length < 2) return out;
  const minX = Math.min(...boxes.map((b) => b.x));
  const maxX = Math.max(...boxes.map((b) => b.x + b.w));
  const minY = Math.min(...boxes.map((b) => b.y));
  const maxY = Math.max(...boxes.map((b) => b.y + b.h));
  const spread = (axis: "x" | "y") => {
    const size = axis === "x" ? "w" : "h";
    const sorted = [...boxes].sort((a, b) => a[axis] - b[axis]);
    const span = (axis === "x" ? maxX - minX : maxY - minY) - sorted.reduce((n, b) => n + b[size], 0);
    const gap = span / (sorted.length - 1);
    let at = axis === "x" ? minX : minY;
    for (const b of sorted) {
      out[b.id] = axis === "x" ? { x: Math.round(at), y: b.y } : { x: b.x, y: Math.round(at) };
      at += b[size] + gap;
    }
  };
  for (const b of boxes) {
    if (kind === "left") out[b.id] = { x: minX, y: b.y };
    if (kind === "right") out[b.id] = { x: maxX - b.w, y: b.y };
    if (kind === "center") out[b.id] = { x: Math.round((minX + maxX) / 2 - b.w / 2), y: b.y };
    if (kind === "top") out[b.id] = { x: b.x, y: minY };
    if (kind === "bottom") out[b.id] = { x: b.x, y: maxY - b.h };
    if (kind === "middle") out[b.id] = { x: b.x, y: Math.round((minY + maxY) / 2 - b.h / 2) };
  }
  if (kind === "distributeX") spread("x");
  if (kind === "distributeY") spread("y");
  return out;
}

// --- tidying up -------------------------------------------------------------------

/**
 * A tidy layout for the cards (subtasks and groups, at their real sizes):
 * left to right in dependency order, each after what it needs, with as few
 * crossing arrows as the layout can manage.
 *
 * Areas are laid out on their own, innermost first: an area's cards (and the
 * areas in it, each now a block of its own size) by the arrows between them,
 * with AREA_PAD all round. Then the area is one block in the layout around
 * it, taking the arrows that cross its border, as the graph draws them. So
 * areas sit the same distance apart, and a card's place only depends on its
 * own area's cards.
 *
 * With `keep`, where the cards are now, it's the stable tidy up: within each
 * area (and outside them), cards and areas keep their top-to-bottom order, so
 * tidying fixes spacing without reshuffling. Cards `keep` doesn't have (new
 * ones) go wherever crosses the fewest arrows, and the result is moved back to
 * where the cards were rather than to the origin.
 */
export function tidyLayout(
  boxes: { id: string; w: number; h: number }[],
  edges: { from: string; to: string }[],
  areas: Area[] = [],
  keep?: Record<string, Point>,
): Record<string, Point> {
  const box = new Map(boxes.map((b) => [b.id, b]));
  const byId = new Map(areas.map((a) => [a.id, a]));
  const parents = areaParents(areas);
  const tops = areas.filter((a) => !parents.has(`areas:${a.id}`)).map((a) => a.id);
  // Areas reachable from the top ones (a cycle of areas holds nothing): a card in any other is laid out on its own.
  const reached = new Set<string>();
  const reach = (id: string) => {
    if (reached.has(id) || !byId.has(id)) return;
    reached.add(id);
    for (const inner of byId.get(id)!.areas ?? []) reach(inner);
  };
  tops.forEach(reach);
  const areaOf = (card: string) => {
    const m = memberOfCard(card);
    const a = parents.get(`${m.kind}:${m.id}`);
    return a && reached.has(a) ? a : undefined;
  };

  type Laid = { w: number; h: number; at: Record<string, Point> };
  /** One level: the cards directly in `area` (the graph when undefined) and its areas as blocks. */
  const lay = (area: string | undefined, seen: Set<string>): Laid | null => {
    const a = area ? byId.get(area) : undefined;
    const cards = boxes.filter((b) => areaOf(b.id) === area).map((b) => b.id);
    const inner = new Map<string, Laid>();
    for (const id of area ? (a?.areas ?? []) : tops) {
      if (seen.has(id) || !reached.has(id)) continue;
      seen.add(id);
      const laid = lay(id, seen);
      if (laid) inner.set(areaKey(id), laid);
    }
    const kids = [...cards.map((id) => box.get(id)!), ...[...inner].map(([id, l]) => ({ id, w: l.w, h: l.h }))];
    if (!kids.length) return null;
    // The kid a card is, or is in.
    const kidOf = (card: string) => (cards.includes(card) ? card : [...inner].find(([, l]) => l.at[card])?.[0]);

    const g = new LayoutGraph();
    // Columns as the packing below makes them: each kid one column after the latest kid it needs.
    g.setGraph({
      rankdir: "LR",
      ranker: earliestRanks as unknown as string,
      nodesep: TIDY_GAP_Y,
      ranksep: TIDY_GAP_X,
      marginx: 0,
      marginy: 0,
    });
    g.setDefaultEdgeLabel(() => ({}));
    for (const k of kids) g.setNode(k.id, { width: k.w, height: k.h });
    const needs = new Map(kids.map((k) => [k.id, new Set<string>()]));
    for (const e of edges) {
      const from = kidOf(e.from);
      const to = kidOf(e.to);
      if (from && to && from !== to) {
        g.setEdge(from, to);
        needs.get(to)!.add(from);
      }
    }
    // The stable tidy up: kept kids, an area by where its kept cards are now.
    const kept: { id: string; w: number; h: number }[] = [];
    const keepHere: Record<string, Point> = {};
    if (keep) {
      for (const id of cards) {
        if (!keep[id]) continue;
        kept.push(box.get(id)!);
        keepHere[id] = keep[id];
      }
      for (const [id, l] of inner) {
        const inside = Object.keys(l.at).filter((c) => keep[c] && box.has(c));
        if (!inside.length) continue;
        const top = Math.min(...inside.map((c) => keep[c].y));
        const bottom = Math.max(...inside.map((c) => keep[c].y + box.get(c)!.h));
        kept.push({ id, w: l.w, h: bottom - top });
        keepHere[id] = { x: Math.min(...inside.map((c) => keep[c].x)), y: top };
      }
    }
    runLayout(g, kept.length ? keepOrder(g, kept, keepHere) : undefined);

    const pad = area ? AREA_PAD : 0;
    const laidOut = (k: { id: string; w: number; h: number }) => {
      const n = g.node(k.id);
      return { x: n.x - k.w / 2, y: n.y - k.h / 2 };
    };
    // Packed to the left: dagre makes a column as wide as its widest kid and centres the rest,
    // so a wide area pushes everything after it far right. Instead, in dagre's left-to-right
    // order, each kid goes right after what it needs (or at the left edge), clear of the kids
    // placed before it.
    const xs = new Map<string, number>();
    const gapX = (a: string, b: string) => (inner.has(a) || inner.has(b) ? TIDY_AREA_GAP_X : TIDY_GAP_X);
    const kidById = new Map(kids.map((k) => [k.id, k]));
    for (const k of [...kids].sort((a, b) => laidOut(a).x - laidOut(b).x || laidOut(a).y - laidOut(b).y)) {
      const y = laidOut(k).y;
      let x = Math.max(
        0,
        ...[...needs.get(k.id)!].filter((n) => xs.has(n)).map((n) => xs.get(n)! + kidById.get(n)!.w + gapX(n, k.id)),
      );
      for (let moved = true; moved;) {
        moved = false;
        for (const [o, ox] of xs) {
          const other = kidById.get(o)!;
          const oy = laidOut(other).y;
          const sideBySide = y < oy + other.h && oy < y + k.h;
          if (sideBySide && x < ox + other.w + gapX(o, k.id) && ox < x + k.w + gapX(o, k.id)) {
            x = ox + other.w + gapX(o, k.id);
            moved = true;
          }
        }
      }
      xs.set(k.id, x);
    }
    const corner = (k: { id: string; w: number; h: number }) => ({ x: xs.get(k.id)!, y: laidOut(k).y });
    const left = Math.min(...kids.map((k) => corner(k).x));
    const top = Math.min(...kids.map((k) => corner(k).y));
    const right = Math.max(...kids.map((k) => corner(k).x + k.w));
    const bottom = Math.max(...kids.map((k) => corner(k).y + k.h));
    const at: Record<string, Point> = {};
    for (const k of kids) {
      const c = corner(k);
      const x = Math.round(c.x - left + pad);
      const y = Math.round(c.y - top + pad);
      const l = inner.get(k.id);
      if (!l) at[k.id] = { x, y };
      else for (const [card, p] of Object.entries(l.at)) at[card] = { x: x + p.x, y: y + p.y };
    }
    return { w: right - left + 2 * pad, h: bottom - top + 2 * pad, at };
  };

  const out: Record<string, Point> = { ...(lay(undefined, new Set())?.at ?? {}) };
  // Back where the cards were: the kept cards' top-left corner stays put.
  const kept = keep ? boxes.filter((b) => keep[b.id] && out[b.id]) : [];
  if (kept.length) {
    const corner = (at: (id: string) => Point | undefined) => {
      const ps = kept.map((b) => at(b.id)).filter((p): p is Point => !!p);
      return { x: Math.min(...ps.map((p) => p.x)), y: Math.min(...ps.map((p) => p.y)) };
    };
    const was = corner((id) => keep![id]);
    const now = corner((id) => out[id]);
    for (const p of Object.values(out)) {
      p.x += was.x - now.x;
      p.y += was.y - now.y;
    }
  }
  return out;
}

/**
 * Dagre's ranks (its columns) as early as they can be: each node as soon after
 * the nodes it needs as their edges allow, the ones that need nothing first.
 * Dagre's own rankers pull nodes towards what they lead to, or (longest-path)
 * as late as possible; tidy up packs cards to the left, so its columns have to
 * be these for the stable tidy up's order to hold within them. Dagre has made
 * the graph acyclic by the time it ranks.
 */
function earliestRanks(lg: LayoutGraph) {
  const waiting = new Map(lg.nodes().map((v) => [v, lg.inEdges(v)?.length ?? 0]));
  const ready = lg.nodes().filter((v) => waiting.get(v) === 0);
  for (const v of ready) lg.node(v).rank = 0;
  while (ready.length) {
    const v = ready.shift()!;
    for (const e of lg.outEdges(v) ?? []) {
      const w = lg.node(e.w);
      const minlen = (lg.edge(e) as { minlen?: number }).minlen ?? 1;
      w.rank = Math.max(w.rank ?? 0, lg.node(v).rank! + minlen);
      waiting.set(e.w, waiting.get(e.w)! - 1);
      if (waiting.get(e.w) === 0) ready.push(e.w);
    }
  }
}

/**
 * Dagre options that keep the cards' current order: siblings (the cards and
 * areas directly in the same area, or directly in the graph) stay in the
 * top-to-bottom order of their middles now. An area's middle is the middle of
 * the kept cards in it.
 *
 * The pairs go to dagre as constraints, so its crossing reduction works around
 * them, but it doesn't always honour them (an entry with nothing to average
 * goes back to its old index). So after it orders a column, `customOrder` puts
 * the kept siblings back in order, in the slots they hold between them. Then
 * `uncross` moves new cards and arrow bends to where fewer lines cross.
 */
function keepOrder(
  g: LayoutGraph,
  kept: { id: string; w: number; h: number }[],
  keep: Record<string, Point>,
): LayoutOptions {
  const { pairs, middles } = siblingOrder(g, kept, keep);
  return {
    constraints: pairs,
    customOrder: (lg, order) => {
      order(lg, { constraints: pairs });
      const layers = new Map<number, string[]>();
      for (const v of lg.nodes()) {
        const { rank, order: at } = lg.node(v);
        if (typeof rank === "number" && typeof at === "number") layers.set(rank, [...(layers.get(rank) ?? []), v]);
      }
      for (const layer of layers.values()) {
        layer.sort((a, b) => lg.node(a).order! - lg.node(b).order!);
        sortLevel((v) => lg.parent(v) || undefined, layer, undefined, middles).forEach(
          (v, i) => (lg.node(v).order = i),
        );
      }
      const columns = [...layers].sort(([a], [b]) => a - b).map(([, layer]) => layer);
      for (const layer of columns) layer.sort((a, b) => lg.node(a).order! - lg.node(b).order!);
      uncross(lg, columns, (v) => middles.has(v)).forEach((column) => column.forEach((v, i) => (lg.node(v).order = i)));
    },
  };
}

/**
 * The columns with fewer lines crossing, moving only what isn't kept: new
 * cards, and the bends of arrows that pass through a column on their way to a
 * later one. Dagre can leave a bend on the wrong side of a kept card, which
 * then crosses other arrows and pulls the card it leads to out of place.
 *
 * It goes over the columns left to right and back, a few times, putting each
 * bend and new card where it crosses the fewest lines to the column before.
 * That can cross more lines to the column after, so the best answer seen is
 * the one returned: the columns as given, unless another crosses fewer.
 *
 * It takes no account of dagre's area borders, as `tidyLayout` never gives
 * dagre any: it lays areas out one at a time, each a plain block in the
 * graph around it.
 */
function uncross(lg: LayoutGraph, columns: string[][], isKept: (v: string) => boolean): string[][] {
  const SWEEPS = 8;
  const before = new Map<string, string[]>();
  const after = new Map<string, string[]>();
  for (const v of columns.flat()) {
    before.set(
      v,
      (lg.inEdges(v) ?? []).map((e) => e.v),
    );
    after.set(
      v,
      (lg.outEdges(v) ?? []).map((e) => e.w),
    );
  }
  let best = columns;
  let fewest = crossings(columns, after);
  // Which way the first sweep goes changes where they end up, so try both.
  for (const startRight of [false, true]) {
    let now = columns;
    for (let sweep = 0; sweep < SWEEPS && fewest > 0; sweep++) {
      const leftwards = (sweep % 2 === 1) !== startRight;
      const next = [...now];
      for (let i = 1; i < next.length; i++) {
        const at = leftwards ? next.length - 1 - i : i;
        next[at] = settleColumn(next[at], next[leftwards ? at + 1 : at - 1], leftwards ? after : before, isKept);
      }
      now = next;
      const count = crossings(now, after);
      if (count < fewest) {
        fewest = count;
        best = now;
      }
    }
  }
  return best;
}

/**
 * One column with everything that isn't kept put where its lines to `beside`,
 * the column next to it, cross the fewest others. Where several places are as
 * good, it goes by the middle of what it's joined to, then by where it was.
 */
function settleColumn(
  column: string[],
  beside: string[],
  joined: Map<string, string[]>,
  isKept: (v: string) => boolean,
): string[] {
  const place = new Map(beside.map((v, i) => [v, i]));
  const was = new Map(column.map((v, i) => [v, i]));
  const ends = new Map(column.map((v) => [v, joined.get(v)!.map((n) => place.get(n)!)]));
  const middle = new Map(
    column.map((v) => {
      const at = ends.get(v)!;
      return [v, at.length ? at.reduce((sum, y) => sum + y, 0) / at.length : was.get(v)!];
    }),
  );
  const byMiddle = (a: string, b: string) => middle.get(a)! - middle.get(b)! || was.get(a)! - was.get(b)!;
  /** Lines crossing between two of the column's nodes, with `a` above `b`. */
  const crossing = (a: string, b: string) => {
    let n = 0;
    for (const x of ends.get(a)!) for (const y of ends.get(b)!) if (x > y) n++;
    return n;
  };

  const out = column.filter(isKept);
  for (const v of column.filter((v) => !isKept(v)).sort(byMiddle)) {
    // Both counted from the top place, as the change each step down makes.
    let lines = 0;
    let misplaced = 0;
    let spot = { at: 0, lines, misplaced };
    out.forEach((other, i) => {
      lines += crossing(other, v) - crossing(v, other);
      misplaced += Math.sign(byMiddle(other, v));
      if (lines < spot.lines || (lines === spot.lines && misplaced < spot.misplaced))
        spot = { at: i + 1, lines, misplaced };
    });
    out.splice(spot.at, 0, v);
  }
  return out;
}

/** How many lines cross between each column and the next. */
function crossings(columns: string[][], after: Map<string, string[]>): number {
  let total = 0;
  for (let i = 0; i + 1 < columns.length; i++) {
    const place = new Map(columns[i + 1].map((v, at) => [v, at]));
    // Where the lines so far end, in order: a new one crosses those ending below it.
    const ended: number[] = [];
    for (const v of columns[i]) {
      for (const end of after
        .get(v)!
        .map((w) => place.get(w)!)
        .sort((a, b) => a - b)) {
        let at = ended.length;
        while (at > 0 && ended[at - 1] > end) at--;
        total += ended.length - at;
        ended.splice(at, 0, end);
      }
    }
  }
  return total;
}

/**
 * One column's nodes, in order, with the kept siblings directly under
 * `parent` sorted by their middles, recursing into areas. Each run of nodes
 * under the same child of `parent` is one item, so an area moves as a block.
 */
function sortLevel(
  parentOf: (v: string) => string | undefined,
  nodes: string[],
  parent: string | undefined,
  middles: Map<string, number>,
): string[] {
  const under = (v: string) => {
    let at = v;
    for (let up = parentOf(at); up && up !== parent; up = parentOf(at)) at = up;
    return at;
  };
  const items: { id: string; nodes: string[] }[] = [];
  for (const v of nodes) {
    const id = under(v);
    if (items.at(-1)?.id === id) items.at(-1)!.nodes.push(v);
    else items.push({ id, nodes: [v] });
  }
  const slots = items.flatMap((it, i) => (middles.has(it.id) ? [i] : []));
  const sorted = slots
    .map((i) => items[i])
    .sort((a, b) => middles.get(a.id)! - middles.get(b.id)! || (a.id < b.id ? -1 : 1));
  slots.forEach((slot, k) => (items[slot] = sorted[k]));
  return items.flatMap((it) =>
    it.nodes.length > 1 || it.nodes[0] !== it.id ? sortLevel(parentOf, it.nodes, it.id, middles) : it.nodes,
  );
}

/** Every pair of siblings in the order of their middles now, and those middles. */
function siblingOrder(
  g: LayoutGraph,
  kept: { id: string; w: number; h: number }[],
  keep: Record<string, Point>,
): { pairs: { left: string; right: string }[]; middles: Map<string, number> } {
  const spans = new Map<string, { top: number; bottom: number }>();
  for (const b of kept) {
    const top = keep[b.id].y;
    const bottom = top + b.h;
    // The card, and every area it's in.
    for (let at: string | undefined = b.id; at; at = g.parent(at) || undefined) {
      const s = spans.get(at);
      spans.set(at, s ? { top: Math.min(s.top, top), bottom: Math.max(s.bottom, bottom) } : { top, bottom });
    }
  }
  const middle = (id: string) => {
    const s = spans.get(id)!;
    return (s.top + s.bottom) / 2;
  };
  const siblings = new Map<string, string[]>();
  for (const id of spans.keys()) {
    const parent = g.parent(id) || "";
    siblings.set(parent, [...(siblings.get(parent) ?? []), id]);
  }
  const pairs: { left: string; right: string }[] = [];
  for (const ids of siblings.values()) {
    ids.sort((a, b) => middle(a) - middle(b) || (a < b ? -1 : 1));
    for (let i = 0; i < ids.length; i++)
      for (let j = i + 1; j < ids.length; j++) pairs.push({ left: ids[i], right: ids[j] });
  }
  return { pairs, middles: new Map([...spans.keys()].map((id) => [id, middle(id)])) };
}

// --- layout -----------------------------------------------------------------------

export const NODE_W = 240;
/** The Planner card's place in layout.json; never a subtask id. */
export const PLANNER = "_planner";
export const PLANNER_W = 200;
const GAP_X = 80;
const GAP_Y = 40;
/** The space a node takes up and down; nodes vary, this is a typical one. */
const NODE_H = 130;

/**
 * Positions for every node: the saved ones as they are, and new nodes placed
 * left to right in dependency order, below whatever is already in their column.
 */
export function placeNodes(graph: Graph, saved: Record<string, Point>): Record<string, Point> {
  const out: Record<string, Point> = {};
  for (const n of graph.nodes) if (saved[n.id]) out[n.id] = saved[n.id];
  const missing = graph.nodes.filter((n) => !out[n.id]);
  if (!missing.length) return out;

  // Depth: the longest chain of dependencies before a node (cycles are cut).
  const preds = new Map<string, string[]>();
  for (const e of graph.edges) preds.set(e.to, [...(preds.get(e.to) ?? []), e.from]);
  const depth = new Map<string, number>();
  const visiting = new Set<string>();
  const depthOf = (id: string): number => {
    const known = depth.get(id);
    if (known !== undefined) return known;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const d = Math.max(-1, ...(preds.get(id) ?? []).map(depthOf)) + 1;
    visiting.delete(id);
    depth.set(id, d);
    return d;
  };

  const colX = (d: number) => d * (NODE_W + GAP_X);
  for (const n of missing) {
    // Right of whatever it depends on, when that's been placed somewhere else.
    const placedPreds = (preds.get(n.id) ?? []).map((p) => out[p]).filter(Boolean);
    const x = placedPreds.length ? Math.max(...placedPreds.map((p) => p.x)) + NODE_W + GAP_X : colX(depthOf(n.id));
    const inColumn = Object.values(out).filter((p) => Math.abs(p.x - x) < NODE_W);
    const y = inColumn.length ? Math.max(...inColumn.map((p) => p.y)) + NODE_H + GAP_Y : 0;
    out[n.id] = { x, y };
  }
  return out;
}

/**
 * Where the Planner card goes until it's laid out: left of the graph's first
 * column, level with the middle of the cards where work starts.
 */
export function plannerSpot(cards: Point[], starts: Point[] = cards): Point {
  if (!cards.length) return { x: 0, y: 0 };
  const ys = (starts.length ? starts : cards).map((p) => p.y);
  return {
    x: Math.min(...cards.map((p) => p.x)) - PLANNER_W - GAP_X,
    y: Math.round((Math.min(...ys) + Math.max(...ys)) / 2),
  };
}

// Dev only: hot-swapping this module would split the caches above from the UI's copy.
if (import.meta.hot) import.meta.hot.accept(() => window.location.reload());
