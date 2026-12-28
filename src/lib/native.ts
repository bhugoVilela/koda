import { Channel, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { StorageOverview, StorageProgress, WorktreeCheck } from "./storage";

export interface RunOutput {
  code: number | null;
  stdout: string;
  stderr: string;
}

export type Program = "gh" | "git" | "claude";

export class CommandError extends Error {
  constructor(
    readonly program: string,
    readonly args: string[],
    readonly output: RunOutput,
  ) {
    super(`${program} ${args.slice(0, 3).join(" ")} failed: ${(output.stderr || output.stdout).trim().slice(0, 500)}`);
  }
}

export function run(program: Program, args: string[], opts: { cwd?: string; stdin?: string } = {}) {
  return invoke<RunOutput>("proc_run", { program, args, cwd: opts.cwd ?? null, stdin: opts.stdin ?? null });
}

/** Run and throw on a non-zero exit. Returns stdout. */
export async function runOk(program: Program, args: string[], opts: { cwd?: string; stdin?: string } = {}) {
  const out = await run(program, args, opts);
  if (out.code !== 0) throw new CommandError(program, args, out);
  return out.stdout;
}

interface LineEvent {
  id: string;
  stream: string;
  line: string;
}
interface ExitEvent {
  id: string;
  code: number | null;
  killed: boolean;
  stderr: string;
}

type Handlers = { onLine: (line: string) => void; onExit: (e: ExitEvent) => void };
const handlers = new Map<string, Handlers>();
let listening: Promise<void> | null = null;

function ensureListening() {
  listening ??= (async () => {
    await listen<LineEvent>("proc-line", (e) => handlers.get(e.payload.id)?.onLine(e.payload.line));
    await listen<ExitEvent>("proc-exit", (e) => {
      const h = handlers.get(e.payload.id);
      handlers.delete(e.payload.id);
      h?.onExit(e.payload);
    });
  })();
  return listening;
}

/** Spawn a process, streaming stdout lines. Resolves when it exits. */
export async function spawn(
  id: string,
  program: Program,
  args: string[],
  cwd: string,
  onLine: (line: string) => void,
): Promise<ExitEvent> {
  await ensureListening();
  return new Promise((resolve, reject) => {
    handlers.set(id, { onLine, onExit: resolve });
    invoke("proc_spawn", { id, program, args, cwd }).catch((e) => {
      handlers.delete(id);
      reject(e);
    });
  });
}

export const kill = (id: string) => invoke<boolean>("proc_kill", { id });

export const githubToken = () => invoke<string>("github_token");
export const reloadEnv = () => invoke<void>("env_reload");

export const storeDir = () => invoke<string>("store_dir");
/** Whether Claude Code trusts the data folder, so it doesn't ask about each folder Koda adds. */
export const claudeTrustsStore = () => invoke<boolean>("claude_trusts_store");
export const storeRead = (path: string) => invoke<string | null>("store_read", { path });
/** Some of a plan's files, as of change number `seq`; `full` when they're all of them. */
export interface PlanFiles {
  id: string;
  seq: number;
  full: boolean;
  /** By path in the plan's folder; null when it's gone. The journal only while it's asked for (`plansWatch`). */
  files: Record<string, string | null>;
}
/**
 * The plans open now, all of them: their changes come to `onPlanFiles`, other plans' don't. `journals` are those whose
 * journal shows: it's long, so it's sent only for them.
 */
export const plansWatch = (ids: string[], journals: string[]) => invoke<void>("plans_watch", { ids, journals });
/** A plan's files, read from disk now: those that changed since an earlier answer's `seq`, or all. */
export const planRead = (id: string, since: number | null) => invoke<PlanFiles>("plan_read", { id, since });
/** Files of an open plan changed. */
export const onPlanFiles = (fn: (changed: PlanFiles) => void) => listen<PlanFiles>("plan-files", (e) => fn(e.payload));
/** Bring a plan made by an older version to this one's layout (subtask folders). True when it changed something. */
export const storeMigratePlan = (id: string) => invoke<boolean>("store_migrate_plan", { id });
/** Replace a plan's graph.json with the user's change; the journal records what changed. */
export const storeChangeGraph = (id: string, was: string | null, text: string) =>
  invoke<boolean>("store_change_graph", { id, was, text });
/** Replace a plan's file if it still says `was` (null: it isn't there); false when something else changed it. */
export const storeSwap = (id: string, file: string, was: string | null, text: string) =>
  invoke<boolean>("store_swap", { id, file, was, text });
/** A PR of a plan as GitHub polling last saw it, for the journal. */
export interface PrSeen {
  repo: string;
  number: number;
  title: string;
  state: "open" | "approved" | "changes_requested" | "merged" | "closed";
  subtask: string | null;
  /** The rest is kept for the koda CLI (.claude/pr-state.json), when known. */
  draft?: boolean;
  reviewDecision?: string | null;
  ci?: string | null;
  /** Review threads not resolved, when they were fetched. */
  unresolved?: number;
  mergeable?: string | null;
  /** Its last commit. */
  head?: string;
  /** When the app fetched it (ISO). */
  fetchedAt?: string;
}
/** Give the journal a plan's PR states: it records what changed since it last looked, once. */
export const storeRecordGithub = (id: string, prs: PrSeen[]) => invoke<number>("store_record_github", { id, prs });
export const storeWrite = (path: string, contents: string) => invoke<void>("store_write", { path, contents });
export const storeAppend = (path: string, line: string) => invoke<void>("store_append", { path, line });
/** The folders directly in a folder of the store, by name. */
export const storeList = (path: string) => invoke<string[]>("store_list", { path });

/** The clone of `slug` (owner/repo) up to two folders deep in `folder`. */
export const findClone = (slug: string, folder: string) =>
  invoke<{ path: string; remote: string } | null>("find_clone", { slug, folder });
/** Make the Code folder if it doesn't exist. Throws why it can't be. */
export const makeCodeFolder = (path: string) => invoke<void>("make_code_folder", { path });
export const pathExists = (path: string) => invoke<boolean>("path_exists", { path });
/** Folders in the home folder that people keep clones in, with how many repositories each has, most first. */
export const codeFolders = () => invoke<{ path: string; repos: number }[]>("code_folders");
/** CLAUDE.md and rules files from home down to `dir`, then Koda's knowledge of `repo` (owner/repo). */
export const collectRules = (dir: string, repo?: string) =>
  invoke<{ path: string; content: string }[]>("collect_rules", { dir, repo: repo ?? null });

export interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}
const rect = (b: Bounds) => ({ ...b, viewportHeight: window.innerHeight });
/** Each site has its own webview in the side panel. */
export type Site = "github" | "jira" | "web";
/** A native webview: a side panel site's, or a browser tab's (by the tab's id). */
export type Pane = Site | { tab: string };
/** Whether a webview has a page to go back or forward to. */
export interface PaneHistory {
  back: boolean;
  forward: boolean;
}
/** With keepPlace, a webview that's already open stays on its page instead of going to `url`. A tab's always does. */
export const panelShow = (site: Pane, url: string, b: Bounds, keepPlace = false) =>
  invoke<void>("panel_show", { site, url, rect: rect(b), keepPlace });
export const panelNavigate = (site: Pane, url: string) => invoke<void>("panel_navigate", { site, url });
export const panelBounds = (site: Pane, b: Bounds) => invoke<void>("panel_bounds", { site, rect: rect(b) });
export const panelHide = (site: Pane) => invoke<void>("panel_hide", { site });
/** Close a browser tab's webview for good. */
export const panelClose = (site: Pane) => invoke<void>("panel_close", { site });
export const panelReload = (site: Pane) => invoke<void>("panel_reload", { site });
/** Back (-1) or forward (1) in the webview's history; Back stops at the page the panel opened in it. */
export const panelGo = (site: Pane, delta: -1 | 1) => invoke<void>("panel_go", { site, delta });
export const panelUrl = (site: Pane) => invoke<string | null>("panel_url", { site });
export const panelSignedIn = () => invoke<boolean | null>("panel_signed_in");
/** A panel webview finished loading a page. */
export const onPanelPage = (fn: (page: { site: Pane; url: string }) => void) =>
  listen<{ site: Pane; url: string }>("panel-page", (e) => fn(e.payload));
/** Where a panel webview can go in its history changed. */
export const onPanelHistory = (fn: (history: { site: Pane } & PaneHistory) => void) =>
  listen<{ site: Pane } & PaneHistory>("panel-history", (e) => fn(e.payload));
/** A panel webview's page changed its title. */
export const onPanelTitle = (fn: (page: { site: Pane; title: string }) => void) =>
  listen<{ site: Pane; title: string }>("panel-title", (e) => fn(e.payload));

/**
 * Resume a review's Claude Code session in `worktree`, in `tab`: a new tab of
 * the floating terminal, which runs it on its first start (open the tab once
 * this resolves). With `pr`, it's that PR's
 * review, and it's told how to change the findings Koda shows (`koda review`).
 */
export const terminalOpenClaude = (worktree: string, session: string, tab: string, pr?: string) =>
  invoke<void>("terminal_open_claude", { worktree, session, tab, pr });

// Dev only: this module holds app-wide state (store, timers, running
// processes). Hot-swapping it would leave the UI on a fresh, empty copy
// while the old one keeps running, so reload the page instead.
if (import.meta.hot) import.meta.hot.accept(() => window.location.reload());

/** A native menu's items, in groups with a separator between; `accelerator` as src/lib/shortcuts.ts writes it. */
export type MenuName = "app" | "file" | "view" | "window" | "help";
export type MenuGroups = { id: string; title: string; description: string; accelerator?: string }[][];
/** Put the actions in the app menu, beside macOS's own items (src-tauri/src/menu.rs). `muted`: no item has a shortcut, macOS's neither. */
export const menuSet = (menus: Record<MenuName, MenuGroups>, muted: boolean) =>
  invoke<void>("menu_set", { menus, muted });
/** Close the app's window; Koda quits with it. */
export const closeWindow = () => getCurrentWindow().close();
/** An action chosen in the app menu, or by its shortcut there, which works wherever the focus is. */
export const onMenu = (fn: (id: string) => void) => listen<string>("menu", (e) => fn(e.payload));

/** A request from the `koda` CLI, waiting for the answer (src-tauri/src/cli.rs). */
export interface KodaRequest {
  id: number;
  request: { cmd?: unknown; [field: string]: unknown };
}
export interface KodaAnswer {
  ok: boolean;
  error?: string;
  /** For `send`: the conversation that got the message. */
  session?: string;
  /** For `assistant`: a turn `now`, one that `started` its Claude, or `queued` after the turn in progress. */
  delivery?: string;
  /** For `approval`: its id, the user's words, and when they sent them (ISO). */
  approval?: { id: string; words: string; at: string; checkedAt?: string };
  /** For `review`: the finding it added or changed, and anything to tell about it. */
  finding?: string;
  note?: string;
  /** For `review list`: the latest round's findings, its number and commit. */
  findings?: unknown[];
  round?: number;
  sha?: string;
  /** For `app`: the actions, and the settings when asked about changing them; or what the action run did. */
  actions?: import("./runActions").ListedAction[];
  settings?: import("./runActions").ListedSetting[];
  did?: string;
}
export const onKodaRequest = (fn: (r: KodaRequest) => void) =>
  listen<KodaRequest>("koda-request", (e) => fn(e.payload));
export const kodaReply = (id: number, answer: KodaAnswer) => invoke<void>("koda_reply", { id, answer });

/** The `koda` CLI's link and its Claude skill (src-tauri/src/install.rs). */
export interface KodaInstallStatus {
  /** `koda`, or `koda-dev` from a dev build. */
  name: string;
  link: string;
  linked: boolean;
  linkOther: string | null;
  /** The link goes to another copy of Koda: that app. */
  otherKoda: string | null;
  /** The app this Koda runs from. */
  running: string;
  onPath: boolean;
  skill: string;
  skillVersion: string | null;
  version: string;
  blocked: string | null;
}
export const kodaInstallStatus = () => invoke<KodaInstallStatus>("koda_install_status");
export const kodaInstall = () => invoke<KodaInstallStatus>("koda_install");
export const kodaUninstall = () => invoke<KodaInstallStatus>("koda_uninstall");

/** What the running Koda was built from (build.rs records it). */
export interface KodaBuildInfo {
  /** Null when it wasn't built in a git clone. */
  commit: string | null;
  subject: string | null;
  /** When that commit was made, in unix seconds. */
  committedAt: number | null;
  /** The branch checked out then; null on a detached HEAD. */
  branch: string | null;
  /** Built with changes that weren't committed. */
  changes: boolean;
  clone: string | null;
  /** The worktree of that clone it was built in, if it was one. */
  worktree: string | null;
  /** Koda Dev: runs from the clone, doesn't update itself. */
  dev: boolean;
  /** The app Koda runs from, when it's not in an Applications folder (a build folder, say). */
  runningFrom: string | null;
  /** Where updates go instead, then: /Applications/Koda.app. */
  installsTo: string | null;
}
export const kodaBuildInfo = () => invoke<KodaBuildInfo>("koda_build_info");

/** Building an update: in a throwaway clone of master, in the background (src-tauri/src/updates.rs). */
export interface KodaUpdateJob {
  state: "idle" | "building" | "built" | "failed" | "cancelled";
  /** What it's doing, in a few words. */
  phase: string | null;
  /** The log's last lines. */
  lines: string[];
  error: string | null;
  /** Which master it's built from: origin's, or the clone's own local master. */
  from: UpdateSource;
  /** The commit being built. */
  commit: string | null;
  subject: string | null;
  /** The built app, waiting to be installed. */
  app: string | null;
  /** The whole log. */
  log: string | null;
  /** Unix seconds. */
  startedAt: number | null;
  finishedAt: number | null;
}
export const kodaUpdateState = () => invoke<KodaUpdateJob>("koda_update_state");
export type UpdateSource = "origin" | "local";
/** Build `from`'s master; `commit` is what the check showed (needed for "local", which stops if it moved). */
export const kodaUpdateBuild = (from: UpdateSource = "origin", commit?: string) =>
  invoke<void>("koda_update_build", { from, commit: commit ?? null });
export const kodaUpdateCancel = () => invoke<void>("koda_update_cancel");
/** Swap in the built app and restart into it: Koda quits. */
export const kodaUpdateInstall = () => invoke<void>("koda_update_install");
export const onKodaUpdate = (fn: (job: KodaUpdateJob) => void) =>
  listen<KodaUpdateJob>("koda-update", (e) => fn(e.payload));

/** The clipboard's text, read natively so WebKit doesn't ask with a "Paste" button. */
export const clipboardText = () => invoke<string>("clipboard_text");

/** Folders directly in `root` that are git worktrees. */
export const worktreeDirs = (root: string) => invoke<string[]>("worktree_dirs", { root });
/** Delete a worktree folder git can't remove (its clone is gone). Only a worktree directly in `root`. */
export const worktreeDelete = (root: string, name: string) => invoke<void>("worktree_delete", { root, name });
/** The task folders and their worktrees, the running Claudes, and the sizes measured so far. Quick. */
export const storageOverview = () => invoke<StorageOverview>("storage_overview");
/** Check every worktree and measure in the background: everything (`all`), or what has no recent size. */
export const storageMeasure = (reviews: string[], all: boolean) => invoke<void>("storage_measure", { reviews, all });
/** Fresh checks of these worktrees, by path. */
export const storageCheck = (paths: string[]) => invoke<Record<string, WorktreeCheck>>("storage_check", { paths });
/**
 * Remove subtasks' worktrees; their files are deleted in the background. One
 * stays when it holds anything `seen` didn't say, or a Claude runs in it: the
 * answer says why, by path.
 */
export const storageRemove = (items: { path: string; seen: WorktreeCheck }[]) =>
  invoke<Record<string, string>>("storage_remove", { items });
/** Bytes of removed worktrees still to be deleted; null once none are. */
export const onStorageFreeing = (fn: (left: number | null) => void) =>
  listen<number | null>("storage-freeing", (e) => fn(e.payload));
export const onStorageProgress = (fn: (p: StorageProgress) => void) =>
  listen<StorageProgress>("storage-progress", (e) => fn(e.payload));

/**
 * Start Claude Code in `worktree` with the prompt file (under `address/` in the data folder) as its first
 * message, in `tab` (as for terminalOpenClaude).
 */
export const terminalStartClaude = (worktree: string, prompt: string, tab: string) =>
  invoke<void>("terminal_start_claude", { worktree, prompt, tab });

/** Put text on the clipboard. */
export const clipboardWrite = (text: string) => invoke<void>("clipboard_write", { text });

/** What a terminal sends the page. */
export type PtyEvent = { kind: "data"; text: string } | { kind: "exit"; code: number | null };

/**
 * Run a story's Claude in a terminal drawn by the page, or attach to it when
 * it's already running (then its recent output comes first, and this resolves
 * true). With `prompt`, `session` starts with that first message; without,
 * it's resumed, or, when it has no transcript yet (a planner's new
 * conversation, or one closed before the user typed), started with none.
 */
export function ptyStoryClaude(
  opts: {
    story: string;
    session: string;
    prompt: string | null;
    /** With `prompt`: resume `session` with it as the next message. */
    resume?: boolean;
    addDirs: string[];
    cwd: string | null;
    /** Added to its system prompt (`--append-system-prompt`). */
    system?: string | null;
    cols: number;
    rows: number;
  },
  onEvent: (e: PtyEvent) => void,
) {
  const channel = new Channel<PtyEvent>();
  channel.onmessage = onEvent;
  return invoke<boolean>("pty_story_claude", { ...opts, onEvent: channel });
}
export const ptyWrite = (session: string, data: string) => invoke<void>("pty_write", { session, data });
export const ptyResize = (session: string, cols: number, rows: number) =>
  invoke<void>("pty_resize", { session, cols, rows });
export const ptyKill = (session: string) => invoke<void>("pty_kill", { session });
/** Sessions with a terminal running in the app. */
export const ptyRunning = () => invoke<string[]>("pty_running");

/** Why Koda stopped a Claude: its subtask is done, or it was idle for as long as Settings allows. */
export type StopReason = "done" | "idle";
/**
 * Stop the Claudes nobody is using, but for those whose terminals are in
 * `front` (src-tauri/src/idle.rs decides). `idleHours`: how long one may be
 * idle, null for ever. Resolves once they've exited, with those stopped; a
 * shell tab's has no `story`.
 */
export const ptyStopIdle = (front: string[], idleHours: number | null) =>
  invoke<{ id: string; story: string | null; reason: StopReason }[]>("pty_stop_idle", { front, idleHours });

/**
 * Start the user's login shell for the floating terminal's tab `id`
 * (`shell-<n>`, also its key for ptyWrite, ptyResize and ptyKill), or attach
 * to it when it's running (then its recent output comes first, and this
 * resolves true). One that has exited is replaced by a fresh one. A new
 * shell starts in `cwd` (an absolute path or `~/…`; $HOME without one) and
 * keeps `label`, both listed by ptyShells.
 */
export function ptyShell(
  opts: { id: string; cwd?: string; label?: string; cols: number; rows: number },
  onEvent: (e: PtyEvent) => void,
) {
  const channel = new Channel<PtyEvent>();
  channel.onmessage = onEvent;
  return invoke<boolean>("pty_shell", { ...opts, onEvent: channel });
}
/** A shell tab of the floating terminal, as the app knows it (src-tauri/src/pty.rs). */
export interface ShellInfo {
  id: string;
  /** The label it was opened with, or renamed to. */
  label: string | null;
  /** The folder it was opened in, when not $HOME. */
  dir: string | null;
  /** Its working folder now, `~` for home; null once it has exited. */
  cwd: string | null;
  /** The program in the foreground, when it isn't the shell itself. */
  program: string | null;
  /** Something other than the shell has the foreground, named or not: a pipeline's first program may be gone. */
  busy: boolean;
  exited: boolean;
}
/** The floating terminal's shell tabs, oldest first: they outlive a page reload. */
export const ptyShells = () => invoke<ShellInfo[]>("pty_shells");
/** A shell tab's working folder, `~` for home; null when its shell isn't running. */
export const ptyShellCwd = (id: string) => invoke<string | null>("pty_shell_cwd", { id });
/**
 * Rename a shell tab: null goes back to its foreground program or folder.
 * The app keeps it, for ptyShells after a reload. False when the tab has no shell yet.
 */
export const ptyShellLabel = (id: string, label: string | null) => invoke<boolean>("pty_shell_label", { id, label });

/** Finder's folder picker. Null when cancelled. */
export const chooseFolder = (prompt: string) => invoke<string | null>("choose_folder", { prompt });

/** How much context a conversation's latest turn used, read from Claude Code's own transcript. */
export interface ContextUse {
  tokens: number;
  model: string | null;
  at: string | null;
}
/** Context use for each session that has a transcript. */
export const claudeContext = (sessions: string[]) => invoke<Record<string, ContextUse>>("claude_context", { sessions });
