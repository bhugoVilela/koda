/**
 * The assistant's conversation, as the UI sees it. Nothing here knows Claude
 * Code's stream-json: `protocol.ts` turns its lines into this, and the UI
 * renders only this. See README.md in this folder.
 */
import type { FileDiff } from "../lib/diff";

/** What the conversation is doing. */
export type Status =
  /** No Claude running. The next message starts one (resuming the session, if there is one). */
  | "off"
  /** Claude is running and waiting for a message. */
  | "idle"
  /** A turn is in progress. */
  | "working";

/** What the current turn is doing, for a status line. */
export type Activity =
  /** Waiting on the model's first token. */
  | "requesting"
  | "thinking"
  | "writing"
  /** A tool is running. */
  | "tool"
  /** A permission prompt or a question waits for the user. */
  | "waiting"
  /** Claude Code is summarising the conversation to free up context (`/compact`, or on its own when it's full). */
  | "compacting";

export interface Turn {
  startedAt: number;
  activity: Activity;
}

/** Who sent a message from one of Koda's plans (`koda send assistant`). */
export interface Sender {
  /** As Koda words it: "the plan's Claude", "the Claude working on \"Search\"". */
  who: string;
  /** The plan's id and title. */
  plan: string;
  planTitle: string;
}

/** An image sent with a message: Claude sees it. */
export interface ImageAttachment {
  kind: "image";
  /** `image/png`, `image/jpeg`, `image/gif` or `image/webp`. */
  mediaType: string;
  /** The image, base64. */
  data: string;
  /** The file it came from, when it was one (a pasted screenshot has none). */
  path?: string;
}

/** A file or folder sent with a message, by its path: Claude reads it as it needs. */
export interface FileAttachment {
  kind: "file";
  path: string;
  dir?: boolean;
}

export type Attachment = ImageAttachment | FileAttachment;

/** A message: the user's, or one from a plan's Claude (with `from`), which the bar labels. */
export interface UserItem {
  kind: "user";
  id: string;
  /** What was said (for a plan's message, its body without Koda's envelope). */
  text: string;
  /** Images and files sent with it. */
  attachments?: Attachment[];
  from?: Sender;
}

/** A block of Claude's reply, markdown. */
export interface TextItem {
  kind: "text";
  id: string;
  text: string;
  /** Still arriving. */
  streaming: boolean;
}

export type ToolState =
  /** Claude is still writing its input. */
  | "preparing"
  /** Running, or waiting for permission (a permission item follows it). */
  | "running"
  | "done"
  /** It ran and failed. */
  | "failed"
  /** The user (or a rule) refused it. */
  | "denied"
  /** Stopped by an interrupt. */
  | "interrupted";

/** What an edit that asks for permission would do, before it's compared with the file (`previewEdit` in changes.ts). */
export type ProposedEdit =
  /** Replace text in a file, one edit after the other. */
  | { kind: "replace"; path: string; edits: { old: string; new: string; all: boolean }[] }
  /** Write a whole file, new or over what's there. */
  | { kind: "write"; path: string; content: string }
  /** Change a notebook's cell. */
  | { kind: "cell"; path: string; mode: "replace" | "insert" | "delete"; cellId?: string; source: string };

export interface ToolItem {
  kind: "tool";
  /** Claude Code's tool use id. */
  id: string;
  /** Tool name, e.g. `Bash`, `Read`, `mcp__server__tool`. */
  name: string;
  /** Its input once complete ({} while preparing). */
  input: Record<string, unknown>;
  state: ToolState;
  /** What it returned (text; images as `[image]`), once it ends. */
  output?: string;
  /** What it changed in a file, once done, for tools that edit files. */
  change?: FileDiff;
  /** When it started running (ms), for a duration while it runs. */
  startedAt?: number;
  /** How long it ran, once it ends. */
  durationMs?: number;
}

export type PermissionState = "asking" | "allowed" | "always" | "denied" | "cancelled";

/** The user's own words, to send to a plan's planner as their approval (approvals.ts). */
export interface ApprovalAsk {
  plan: string;
  planTitle: string;
  /** A message the user typed in the bar, whole. */
  words: string;
  /** When they sent it (ms). */
  at: number;
  /** How many attachments it had: they aren't sent. */
  attachments: number;
}

/** A permission prompt, in the flow after the tool call it's about. */
export interface PermissionItem {
  kind: "permission";
  /** The request's id: what an answer names. */
  id: string;
  toolUseId: string;
  toolName: string;
  input: Record<string, unknown>;
  /** Claude Code's one-line description of the call, if any. */
  description?: string;
  /** What it would change, when it's a file edit. */
  edit?: ProposedEdit;
  /** The path that needs approval, if it's about one. */
  blockedPath?: string;
  /** What "Always allow" would allow, e.g. `echo hi *`; absent when it isn't offered. */
  always?: string;
  /** `always` is a folder: edits in it, and only until Claude restarts. Otherwise it's a rule, kept for good. */
  sessionEdits?: boolean;
  /** It asks to send the user's words to a planner as their approval: Koda's own prompt, not a command's. */
  approval?: ApprovalAsk;
  /** Koda refused it without asking the user: why. */
  refused?: string;
  state: PermissionState;
}

/** One of the questions Claude asks at once. */
export interface Question {
  /** The question, whole. */
  text: string;
  /** A word or two on what it's about. */
  header: string;
  options: { label: string; description: string }[];
  /** Several options may be picked. */
  multi: boolean;
  /** What the user answered: an option's label (several joined with ", "), or their own words. */
  answer?: string;
}

export type QuestionState =
  | "asking"
  | "answered"
  /** The user didn't want to answer: Claude was told, and carried on. */
  | "skipped"
  /** An interrupt, or Claude stopping, ended it. */
  | "cancelled";

/** Claude asks the user to choose, in place of the tool call that asks. */
export interface QuestionItem {
  kind: "question";
  /** The tool call's id: what an answer names. */
  id: string;
  questions: Question[];
  state: QuestionState;
}

/** The user interrupted the turn. */
export interface InterruptedItem {
  kind: "interrupted";
  id: string;
}

/** Something went wrong: an API error, a failed turn, Claude stopping. */
export interface ErrorItem {
  kind: "error";
  id: string;
  message: string;
}

/**
 * One of Claude Code's own commands, run from the bar (`/compact`, `/context`,
 * `/usage`) or by Koda for it (a model change): not a message to Claude.
 */
export interface CommandItem {
  kind: "command";
  id: string;
  /** Without its slash: `compact`, `context`, `usage`, `model`. */
  name: string;
  /** What followed it, e.g. the model for `model`; "" when nothing did. */
  args: string;
  state: "running" | "done" | "failed";
  /** What it printed (markdown), once it has. */
  output?: string;
}

/** The conversation was summarised to free up context: what came before is still shown, but Claude has a summary. */
export interface CompactedItem {
  kind: "compacted";
  id: string;
  /** Claude Code did it on its own, the context being full (not `/compact`). */
  auto: boolean;
  /** The context's size before and after, in tokens, when known. */
  tokensBefore?: number;
  tokensAfter?: number;
}

export type Item =
  | UserItem
  | TextItem
  | ToolItem
  | PermissionItem
  | QuestionItem
  | InterruptedItem
  | ErrorItem
  | CommandItem
  | CompactedItem;

/** A model Claude Code offers, as its `/model` lists them. */
export interface ModelOption {
  /** What `--model` takes: `default`, an alias (`sonnet`) or a model's id. */
  value: string;
  /** The model it stands for now, e.g. `claude-sonnet-5-5`; "" when not known. */
  model: string;
  /** e.g. "Sonnet 5.5", "Default (recommended)". */
  name: string;
  description: string;
  /** Older models, listed only when asked for. */
  more?: boolean;
}

/**
 * What the installed Claude Code offers, from its answer to Koda's
 * `initialize`: kept between runs, since Claude starts only with the first
 * message.
 */
export interface ClaudeInfo {
  models: ModelOption[];
  /** The names of the commands it takes (without slashes), or null when not known. */
  commands: string[] | null;
}

export interface Conversation {
  /** Claude Code's session id, once known: what resumes the conversation. */
  sessionId: string | null;
  status: Status;
  /** The turn in progress, while working. */
  turn: Turn | null;
  items: Item[];
  /** The model of the latest turn, e.g. `claude-opus-5-5`. */
  model?: string;
  /** What the conversation has cost so far in this run, in USD. */
  costUsd: number;
  /** What Claude Code offers: models, commands. */
  claude: ClaudeInfo;
}

/**
 * The models to offer before Claude Code has said which it has: its aliases,
 * which every version takes.
 */
export const FALLBACK_MODELS: ModelOption[] = [
  { value: "default", model: "", name: "Default (recommended)", description: "Claude Code's own choice" },
  { value: "opus", model: "", name: "Opus", description: "For complex work and everyday tasks" },
  { value: "sonnet", model: "", name: "Sonnet", description: "Most efficient for simpler tasks" },
  { value: "haiku", model: "", name: "Haiku", description: "Fastest for quick answers" },
];

export const unknownClaude = (): ClaudeInfo => ({ models: FALLBACK_MODELS, commands: null });

export const emptyConversation = (
  sessionId: string | null = null,
  claude: ClaudeInfo = unknownClaude(),
): Conversation => ({
  sessionId,
  status: "off",
  turn: null,
  items: [],
  costUsd: 0,
  claude,
});

/** The permission prompts waiting for an answer. */
export const asking = (c: Conversation) =>
  c.items.filter((i): i is PermissionItem => i.kind === "permission" && i.state === "asking");

/** What waits for the user, oldest first: permission prompts and questions. */
export const pending = (c: Conversation) =>
  c.items.filter(
    (i): i is PermissionItem | QuestionItem =>
      (i.kind === "permission" || i.kind === "question") && i.state === "asking",
  );
