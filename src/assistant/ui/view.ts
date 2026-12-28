/**
 * How the bar shows the conversation model: exchanges, tool rows (grouped),
 * permission prompts. Pure functions of model.ts, so they're tested apart
 * from React. Nothing here knows Claude Code's stream-json.
 */
import type {
  CommandItem,
  CompactedItem,
  Conversation,
  ErrorItem,
  InterruptedItem,
  Item,
  PermissionItem,
  ProposedEdit,
  QuestionItem,
  TextItem,
  ToolItem,
  UserItem,
} from "../model";
import { pending } from "../model";

/** One thing the thread draws. Consecutive tool calls of the same kind share a row. */
export type Block =
  | UserItem
  | TextItem
  | PermissionItem
  | QuestionItem
  | InterruptedItem
  | ErrorItem
  | CommandItem
  | CompactedItem
  | { kind: "tools"; id: string; tools: ToolItem[] };

/** A message and everything after it, up to the next message. */
export interface Exchange {
  id: string;
  blocks: Block[];
}

/** Whether an item starts an exchange: a message, or a command the user ran (a model switch doesn't). */
const startsExchange = (item: Item) => item.kind === "user" || (item.kind === "command" && item.name !== "model");

/** The conversation's items as exchanges, each starting at one of the user's messages or commands. */
export function exchanges(items: readonly Item[]): Exchange[] {
  const out: Exchange[] = [];
  for (const item of items) {
    if (startsExchange(item) || !out.length) out.push({ id: item.id, blocks: [] });
    const blocks = out[out.length - 1].blocks;
    const last = blocks[blocks.length - 1];
    if (item.kind === "tool") {
      if (last?.kind === "tools" && groupKey(last.tools[0]) === groupKey(item)) last.tools.push(item);
      else blocks.push({ kind: "tools", id: item.id, tools: [item] });
    } else blocks.push(item);
  }
  return out;
}

/**
 * Whether the conversation got something the user would want to see between
 * `before` and `after`: a turn ended (a reply, an error, a stop), or a plan's
 * message arrived. While the bar is closed, it puts a dot on the mascot.
 */
export function hasNews(before: Conversation, after: Conversation): boolean {
  if (before.status === "working" && after.status !== "working") return true;
  const known = new Set(before.items.map((i) => i.id));
  return after.items.some((i) => i.kind === "user" && i.from && !known.has(i.id));
}

const str = (v: unknown) => (typeof v === "string" ? v : "");

/** A shell command's first words, up to three plain ones: `gh pr view 4812` → `gh pr view`. */
export function commandHead(command: string): string {
  const words: string[] = [];
  for (const w of command.trim().split(/\s+/)) {
    if (words.length === 3 || !/^[A-Za-z][\w.-]*$/.test(w)) break;
    words.push(w);
  }
  return words.join(" ") || command.trim().split(/\s+/)[0] || "";
}

/** The last two parts of a path, which say which file it is. */
export function shortPath(path: string): string {
  const parts = path.split("/").filter(Boolean);
  return parts.length > 2 ? `…/${parts.slice(-2).join("/")}` : path;
}

/** What groups tool calls into one row: the same tool, and for shell commands the same command. */
export function groupKey(tool: ToolItem): string {
  if (tool.name === "Bash") return `Bash:${commandHead(str(tool.input.command))}`;
  return tool.name;
}

/** Label parts: plain text and code. */
export type Label = { text?: string; code?: string }[];

function mcpName(name: string): [string, string] | null {
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  return m ? [m[1], m[2]] : null;
}

/** One tool call's row label. */
export function toolLabel(tool: ToolItem): Label {
  const i = tool.input;
  switch (tool.name) {
    case "Bash":
      return str(i.command) ? [{ code: str(i.command).split("\n")[0] }] : [{ text: "Run a command" }];
    case "Read":
      return [{ text: "Read " }, { code: shortPath(str(i.file_path)) }];
    case "Edit":
    case "MultiEdit":
      return [{ text: "Edit " }, { code: shortPath(str(i.file_path)) }];
    case "Write":
      return [{ text: tool.change?.status === "added" ? "Create " : "Write " }, { code: shortPath(str(i.file_path)) }];
    case "NotebookEdit":
      return [{ text: "Edit " }, { code: shortPath(str(i.notebook_path)) }];
    case "Grep":
      return [{ text: "Search " }, { code: str(i.pattern) }];
    case "Glob":
      return [{ text: "Find " }, { code: str(i.pattern) }];
    case "WebFetch":
      return [{ text: "Fetch " }, { code: str(i.url) }];
    case "WebSearch":
      return [{ text: "Search the web for " }, { code: str(i.query) }];
    case "Task":
    case "Agent":
      return [{ text: `Agent · ${str(i.description) || "a subtask"}` }];
    case "AskUserQuestion":
      return [{ text: "Ask you a question" }];
    case "TodoWrite":
      return [{ text: "Update the to-do list" }];
  }
  const mcp = mcpName(tool.name);
  if (mcp) return [{ text: `${mcp[0]} · ` }, { code: mcp[1] }];
  return [{ code: tool.name }];
}

/** Tools that change files. */
const EDITS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);

/** The lines a row's calls added and removed in files, or null when none changed one. */
export function rowChanges(tools: readonly ToolItem[]): { additions: number; deletions: number } | null {
  const changes = tools.flatMap((t) => (t.change ? [t.change] : []));
  if (!changes.length) return null;
  return {
    additions: changes.reduce((n, c) => n + c.additions, 0),
    deletions: changes.reduce((n, c) => n + c.deletions, 0),
  };
}

/** A row's label for one tool or several of a kind: `gh pr view ×3`, "Read 3 files". */
export function rowLabel(tools: readonly ToolItem[]): Label {
  if (tools.length === 1) return toolLabel(tools[0]);
  const n = tools.length;
  const name = tools[0].name;
  if (name === "Bash") return [{ code: commandHead(str(tools[0].input.command)) }, { text: ` ×${n}` }];
  if (name === "Read") return [{ text: `Read ${n} files` }];
  if (EDITS.has(name)) {
    const files = new Set(tools.map((t) => str(t.input.file_path) || str(t.input.notebook_path))).size;
    if (files === 1) return [...toolLabel(tools[tools.length - 1]), { text: ` ×${n}` }];
    return [{ text: `${name === "Write" ? "Write" : "Edit"} ${files} files` }];
  }
  if (name === "Grep" || name === "Glob" || name === "WebSearch") return [{ text: `${n} searches` }];
  return [...toolLabel(tools[0]).filter((p) => !p.code || name.startsWith("mcp__")), { text: ` ×${n}` }];
}

/** The call as a line of input, for the expanded row and the permission prompt: the command, the path… */
export function inputLine(name: string, input: Record<string, unknown>): string {
  if (name === "Bash") return str(input.command);
  for (const key of ["file_path", "notebook_path", "url", "pattern", "query", "description", "path"]) {
    if (str(input[key])) return str(input[key]);
  }
  const json = JSON.stringify(input);
  return json === "{}" ? "" : json;
}

export type RowState = "running" | "done" | "failed" | "denied" | "interrupted";

/** A row's state: running while any runs, else the worst. */
export function rowState(tools: readonly ToolItem[]): RowState {
  const states = tools.map((t) => t.state);
  if (states.some((s) => s === "preparing" || s === "running")) return "running";
  for (const s of ["failed", "denied", "interrupted"] as const) if (states.includes(s)) return s;
  return "done";
}

/** How long a row's tools ran, in all. */
export function rowDuration(tools: readonly ToolItem[]): number | null {
  const ms = tools.map((t) => t.durationMs).filter((d): d is number => d !== undefined);
  return ms.length ? ms.reduce((a, b) => a + b, 0) : null;
}

export function seconds(ms: number): string {
  return ms < 10_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms / 1000)}s`;
}

/** A tool's output for the expanded row, cut to a readable length. */
export function clipOutput(text: string, maxLines = 40, maxChars = 4000): string {
  let out = text.length > maxChars ? text.slice(0, maxChars) : text;
  const lines = out.split("\n");
  if (lines.length > maxLines) out = lines.slice(0, maxLines).join("\n");
  const more = text.split("\n").length - out.split("\n").length;
  return out === text ? text : `${out.replace(/\s+$/, "")}\n… ${more > 0 ? `${more} more lines` : "more"}`;
}

/** What an edit's prompt asks, once it's known whether the file is there (`created`). */
export function editTitle(edit: ProposedEdit, created?: boolean): string {
  if (edit.kind === "cell") return "Edit this notebook?";
  if (created) return "Create this file?";
  if (edit.kind === "replace") return "Edit this file?";
  return created === false ? "Overwrite this file?" : "Write this file?";
}

/** A permission prompt's title: Claude Code's description of the call, or what it is. */
export function permissionTitle(p: PermissionItem): string {
  if (p.approval) return `Send your words to ${p.approval.planTitle}'s planner as your approval?`;
  // Claude Code describes an edit by its file's name alone.
  if (p.edit) return editTitle(p.edit);
  if (p.description) return /[?.!]$/.test(p.description) ? p.description : `${p.description}?`;
  if (p.toolName === "Bash") return "Run this command?";
  if (p.toolName === "WebFetch") return "Fetch this page?";
  const mcp = mcpName(p.toolName);
  return mcp ? `Use ${mcp[0]}'s ${mcp[1]}?` : `Use ${p.toolName}?`;
}

/** An answered prompt's one line: "Allowed", "Always allowed", "Denied", "Cancelled". */
export function permissionOutcome(p: PermissionItem): { yes: boolean; text: string } {
  if (p.refused) return { yes: false, text: "Koda refused" };
  switch (p.state) {
    case "allowed":
      return { yes: true, text: "Allowed" };
    case "always":
      return { yes: true, text: p.sessionEdits ? "Allowed for this session" : "Always allowed" };
    case "denied":
      return { yes: false, text: "Denied" };
    default:
      return { yes: false, text: "Not answered" };
  }
}

/** Tokens, short: 47305 → "47k". */
export function tokens(n: number): string {
  return n >= 1_000_000
    ? `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`
    : n >= 1000
      ? `${Math.round(n / 1000)}k`
      : `${n}`;
}

/**
 * The line under a turn while Claude works with nothing visibly moving, or
 * null when something moves (text streaming, a tool or a command running, a
 * prompt or a question asking).
 */
export function quietLine(c: Conversation): string | null {
  if (c.status !== "working" || !c.turn) return null;
  if (pending(c).length) return null;
  const last = c.items[c.items.length - 1];
  if (last?.kind === "text" && last.streaming) return null;
  if (last?.kind === "tool" && (last.state === "running" || last.state === "preparing")) return null;
  if (last?.kind === "command" && last.state === "running") return null;
  return c.turn.activity === "compacting" ? "Compacting the conversation…" : "Thinking…";
}

/**
 * Ready-made prompts for the empty state (not tied to the screen, in v1), one
 * for each thing the assistant does well: where plans stand and what changed
 * (from their files, across plans), and a small action it can take (marking
 * PRs ready, after the prompt). A click sends one as it is.
 */
export const SUGGESTIONS = [
  "Where does each of my plans stand?",
  "What changed in my plans today?",
  "Which of my draft PRs could be marked ready?",
];
