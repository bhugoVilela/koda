/**
 * The plan Koda comes with, for changing Koda itself: a planner, a guide to
 * each part of the code, and a small first change. Offered on the setup screen
 * and in Settings › Setup & updates, and added only when the user says so.
 *
 * Its texts are in plan-files/starter/. They point into the clone Koda was
 * built from, whose docs/dev/ has the knowledge itself, so updating the clone
 * updates what the guides know. A plan that was added isn't rewritten.
 */

import { kodaBuildInfo, pathExists, run, storeRead } from "./native";
import { getState, setPersisted } from "./store";
import { addStory, PLANNER, storyPath, type Graph, type Point } from "./stories";
import FIRST_CHANGE from "../../plan-files/starter/first-change.md?raw";
import GUIDE from "../../plan-files/starter/guide.md?raw";
import MEMORY from "../../plan-files/starter/memory.md?raw";

/** A part of Koda: an area of the plan, its guide, and the file that explains it. */
export interface Part {
  id: string;
  title: string;
  /** From the clone's root. */
  file: string;
  covers: string;
}

export const PARTS: readonly Part[] = [
  {
    id: "plan-view",
    title: "Plan view",
    file: "docs/dev/plan-view.md",
    covers: "a plan's tab: the graph and its cards, the camera and jumps, subtask pages",
  },
  {
    id: "plans-and-koda",
    title: "Plans and the koda command",
    file: "docs/dev/plans-and-koda.md",
    covers: "plans' files, the koda command, the journal, messages between Claudes, briefings",
  },
  {
    id: "claudes-and-terminals",
    title: "Claudes and terminals",
    file: "docs/dev/claudes-and-terminals.md",
    covers: "starting, resuming and stopping Claudes, their states, the drawer, the floating terminal",
  },
  {
    id: "board-and-reviews",
    title: "Board and reviews",
    file: "docs/dev/board-and-reviews.md",
    covers: "the Board, My PRs, reviews and posting them, diffs, Local review",
  },
  {
    id: "assistant",
    title: "Assistant",
    file: "docs/dev/assistant.md",
    covers: "the bar on ⌘K and the Claude behind it",
  },
  {
    id: "app-shell",
    title: "App shell",
    file: "docs/dev/app-shell.md",
    covers: "tabs, side panel, Settings, shortcuts, setup, storage, updates",
  },
];

/** What adding the plan needs to know about the clone. */
export interface Source {
  clone: string;
  /** owner/repo, from its origin; null without one. */
  repo: string | null;
}

const fill = (text: string, values: Record<string, string>) =>
  text.replace(/\{\{(\w+)\}\}/g, (_, key: string) => values[key] ?? "");

/** The owner/repo a git remote's address ends in. */
export const repoOf = (remote: string): string | null =>
  /[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(remote.trim())?.[1] ?? null;

/** The plan's files, but for those every new plan gets. */
export function starterFiles({ clone, repo }: Source) {
  const guide = (p: Part) => `guide-${p.id}`;
  const graph: Graph = {
    version: 1,
    nodes: [
      {
        id: "first-change",
        title: "Make your first change",
        status: "todo",
        summary: "Something small, start to finish: edit, see it in Koda Dev, check, merge, update the app.",
        prs: [],
      },
      ...PARTS.map((p) => ({
        id: guide(p),
        title: `Guide: ${p.title}`,
        status: "todo" as const,
        summary: `Ask how it works, or where to change it: ${p.covers}.`,
        prs: [],
      })),
    ],
    edges: [],
    areas: PARTS.map((p) => ({ id: p.id, title: p.title, nodes: [guide(p)] })),
  };
  // Laid out here, as tidying up puts the first change last. A guide whose title takes two lines gets more room.
  const positions: Record<string, Point> = { "first-change": { x: 248, y: 0 } };
  let y = 80;
  for (const part of PARTS) {
    positions[guide(part)] = { x: 248, y };
    y += `Guide: ${part.title}`.length > 30 ? 118 : 102;
  }
  positions[PLANNER] = { x: 0, y: Math.round((y - 102) / 2) };
  // The folder that holds the clone: its Claudes find it there, whether or not it's in the Code folder.
  const workspace = clone.replace(/\/+$/, "").replace(/\/[^/]*$/, "") || "/";
  const rows = PARTS.map((p) => `| \`${p.id}\` | \`${p.file}\` | ${p.covers} |`).join("\n");
  return {
    story: { title: "Koda", ...(repo ? { repos: [repo] } : {}), workspace },
    graph,
    layout: { positions },
    // The table's rows follow its head, with no line between.
    memory: fill(MEMORY.replace(/\n\n\{\{parts\}\}/, "\n{{parts}}"), { clone, parts: rows }),
    specs: {
      "first-change": fill(FIRST_CHANGE, { clone }),
      ...Object.fromEntries(
        PARTS.map((p) => [guide(p), fill(GUIDE, { clone, title: p.title, file: p.file, covers: p.covers })]),
      ),
    } as Record<string, string>,
  };
}

export type StarterState =
  | { kind: "added"; id: string }
  | { kind: "ready"; clone: string }
  /** It can't be added: why, as a sentence. */
  | { kind: "no-clone"; why: string };

/** Whether the plan is there already, or what's in the way of adding it. */
export async function starterState(): Promise<StarterState> {
  const id = getState().p.starterPlan;
  if (id && (await storeRead(storyPath(id, "story.json")).catch(() => null))) return { kind: "added", id };
  const info = await kodaBuildInfo();
  // A worktree's Koda Dev has the worktree's own docs, which may say more than the clone's.
  const clone = info.worktree ?? info.clone;
  if (!clone)
    return { kind: "no-clone", why: "This Koda wasn't built in a git clone, so the plan has no code to point to." };
  const has = (path: string) => pathExists(`${clone}/${path}`).catch(() => false);
  if (!(await has(".git")))
    return {
      kind: "no-clone",
      why: `The plan points to Koda's code, which was in \`${clone}\` when this Koda was built and isn't now. Build Koda from where the clone is, then add the plan.`,
    };
  // An update builds origin's master, which the clone's own files can be behind.
  if (!(await has(PARTS[0].file)))
    return {
      kind: "no-clone",
      why: `The code in \`${clone}\` is older than this Koda and doesn't have what the plan points to. Bring it up to date with \`git pull\`, then add the plan.`,
    };
  return { kind: "ready", clone };
}

let adding: Promise<string> | null = null;

/**
 * Add the plan, with a tab that doesn't come to the front, and remember which
 * it is. No Claude starts until the user opens one. Returns its id, also when
 * it was there already. Throws why it couldn't be added.
 */
export const addStarterPlan = (): Promise<string> => (adding ??= add().finally(() => (adding = null)));

async function add(): Promise<string> {
  const state = await starterState();
  if (state.kind === "added") return state.id;
  if (state.kind === "no-clone") throw new Error(state.why);
  const { clone } = state;
  const remote = await run("git", ["-C", clone, "remote", "get-url", "origin"]).catch(() => null);
  const id = await addStory(starterFiles({ clone, repo: remote?.code === 0 ? repoOf(remote.stdout) : null }));
  setPersisted((p) => ({ ...p, starterPlan: id }));
  return id;
}

/** "No thanks" on the setup screen, which doesn't ask again. Settings still offers it. */
export const declineStarterPlan = () => setPersisted((p) => ({ ...p, starterPlan: null }));
