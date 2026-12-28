/**
 * Claude Code's headless stream-json protocol, both ways: its stdout lines in,
 * turned into the conversation model (model.ts); the user's actions out, as
 * stdin lines. This is the only file in Koda that knows stream-json, so a
 * Claude Code change is fixed here, against fixtures recorded from the real
 * thing (fixtures/, README.md).
 *
 * Every function is pure: it takes a `State` and returns a new one, with the
 * lines to write, if any. Times come in as `now` (ms), so replays are exact.
 */
import { CLAUDE_CODE } from "../lib/claudeCode";
import type { FileDiff } from "../lib/diff";
import { cellHeader, patchChange, textChange, type PatchHunk } from "./changes";
import type {
  ApprovalAsk,
  Attachment,
  ClaudeInfo,
  CommandItem,
  Conversation,
  ErrorItem,
  Item,
  PermissionItem,
  PermissionState,
  ProposedEdit,
  Question,
  QuestionItem,
  TextItem,
  ToolItem,
  ToolState,
  UserItem,
} from "./model";
import { emptyConversation, FALLBACK_MODELS, pending } from "./model";

/** A control request of ours that waits for Claude Code's answer. */
type Pending = { kind: "initialize" } | { kind: "model"; value: string };

/** What the protocol tracks beyond the model: never shown, never seen outside this file. */
interface Wire {
  /** The API message whose blocks are streaming. */
  message: string | null;
  /** Each permission request's suggested rules, sent back by "Always allow". */
  suggestions: Record<string, unknown[]>;
  /** Each open question's request, by its tool call: its id, and the input its answer sends back. */
  questions: Record<string, { requestId: string; input: Json }>;
  /** An interrupt was sent this turn. */
  interrupting: boolean;
  /** This turn already shows an error or an interruption, so its result adds none. */
  turnEnded: boolean;
  /** For ids of items that have none of their own. */
  next: number;
  /** Our control requests waiting for an answer, by request id. */
  pending: Record<string, Pending>;
  /**
   * The conversation was just compacted: Claude Code replays the last command's
   * output, which isn't new. Until the next message from the model.
   */
  afterCompact: boolean;
  /** The command this turn runs (its item's id), until the turn's result. */
  command: string | null;
  /** The Claude Code running, when known: what the app read at start, then what the session says. */
  version: string | null;
  /** This run already said it can't read some of Claude Code's output. */
  unreadable: boolean;
}

export interface State {
  conversation: Conversation;
  wire: Wire;
}

/** A new state, and what to write to Claude's stdin. */
export interface Step {
  state: State;
  lines: string[];
}

export type Answer = "allow" | "always" | "deny";

/** What a denied tool call tells Claude. It also marks the call as denied in a transcript. */
export const DENIED = "The user denied this in Koda.";

/** What a skipped question tells Claude. It also marks it as skipped in a transcript. */
export const SKIPPED = "The user didn't answer this in Koda: they skipped it, or wrote a message instead.";

/** The tool Claude asks the user with. */
const ASK = "AskUserQuestion";

/** Claude Code's result for a call that an interrupt stopped. */
const REJECTED = "User rejected tool use";

/**
 * How an attachment's path reads to Claude: a text block of its own in the
 * user's message, after the image it names, if any. Read back from a
 * transcript by `messageContent`.
 */
const ATTACHED = /^\[Attached (file|folder|image): (.+)\]$/;
const attachedLine = (what: "file" | "folder" | "image", path: string) => `[Attached ${what}: ${path}]`;

export function initialState(conversation: Conversation = emptyConversation()): State {
  return {
    conversation,
    wire: {
      message: null,
      suggestions: {},
      questions: {},
      interrupting: false,
      turnEnded: false,
      next: 1,
      pending: {},
      afterCompact: false,
      command: null,
      version: null,
      unreadable: false,
    },
  };
}

/**
 * Arguments for `claude`: headless, stream-json both ways, partial messages
 * for streaming text, and permission prompts sent to us on stdio. Without
 * `--permission-prompt-tool stdio`, `--permission-prompts host` alone denies
 * every prompt (Claude Code 2.1.353). The system prompt isn't snapshotted, like
 * Koda's other Claudes, so instructions as they are now reach a resumed session.
 * `model` is the user's choice (`opus`, a model's id…); none, or `default`,
 * leaves it to Claude Code (the user's own setting, or its default).
 */
export function launchArgs(opts: { resume?: string | null; model?: string | null; extra?: string[] } = {}): string[] {
  return [
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--permission-prompts",
    "host",
    "--permission-prompt-tool",
    "stdio",
    "--system-prompt-snapshot",
    "off",
    ...(opts.resume ? ["--resume", opts.resume] : []),
    ...(opts.model && opts.model !== "default" ? ["--model", opts.model] : []),
    ...(opts.extra ?? []),
  ];
}

// --- Small helpers -------------------------------------------------------

type Json = Record<string, unknown>;

const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

function parse(line: string): Json | null {
  try {
    const v: unknown = JSON.parse(line);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : null;
  } catch {
    return null;
  }
}

function withConversation(s: State, patch: Partial<Conversation>): State {
  return { ...s, conversation: { ...s.conversation, ...patch } };
}

function withWire(s: State, patch: Partial<Wire>): State {
  return { ...s, wire: { ...s.wire, ...patch } };
}

function mapItems(s: State, f: (i: Item) => Item): State {
  return withConversation(s, { items: s.conversation.items.map(f) });
}

function push(s: State, item: Item): State {
  return withConversation(s, { items: [...s.conversation.items, item] });
}

function newId(s: State, prefix: string): [State, string] {
  return [withWire(s, { next: s.wire.next + 1 }), `${prefix}${s.wire.next}`];
}

function setActivity(s: State, activity: NonNullable<Conversation["turn"]>["activity"]): State {
  const turn = s.conversation.turn;
  return turn ? withConversation(s, { turn: { ...turn, activity } }) : s;
}

/** A tool result's content as text. */
function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  return arr(content)
    .map((b) => {
      const block = obj(b);
      if (block.type === "text") return str(block.text) ?? "";
      if (block.type === "image") return "[image]";
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

/** The questions in AskUserQuestion's input, with their `answers` (by question, as Claude Code keeps them). */
function questionsIn(input: Json, answers: Json = {}): Question[] {
  return arr(input.questions)
    .map(obj)
    .flatMap((q) => {
      const text = str(q.question);
      if (!text) return [];
      const answer = str(answers[text]);
      return [
        {
          text,
          header: str(q.header) ?? "",
          options: arr(q.options)
            .map(obj)
            .flatMap((o) => {
              const label = str(o.label);
              return label ? [{ label, description: str(o.description) ?? "" }] : [];
            }),
          multi: q.multiSelect === true,
          ...(answer !== undefined ? { answer } : {}),
        },
      ];
    });
}

/** A question's item in place of the tool call that asks it (or at the end, when the call isn't shown). */
function placeQuestion(s: State, item: QuestionItem): State {
  return s.conversation.items.some((i) => i.kind === "tool" && i.id === item.id)
    ? mapItems(s, (i) => (i.kind === "tool" && i.id === item.id ? item : i))
    : push(s, item);
}

/** What a file edit's input would do, for its permission prompt; undefined for other tools. */
function proposedEdit(tool: string, input: Json): ProposedEdit | undefined {
  const path = str(input.file_path) ?? str(input.notebook_path);
  if (!path) return undefined;
  const replacement = (e: Json) => ({
    old: str(e.old_string) ?? "",
    new: str(e.new_string) ?? "",
    all: e.replace_all === true,
  });
  switch (tool) {
    case "Edit":
      return { kind: "replace", path, edits: [replacement(input)] };
    case "MultiEdit":
      return { kind: "replace", path, edits: arr(input.edits).map((e) => replacement(obj(e))) };
    case "Write":
      return { kind: "write", path, content: str(input.content) ?? "" };
    case "NotebookEdit":
      return {
        kind: "cell",
        path,
        mode: input.edit_mode === "insert" || input.edit_mode === "delete" ? input.edit_mode : "replace",
        cellId: str(input.cell_id),
        source: str(input.new_source) ?? "",
      };
    default:
      return undefined;
  }
}

/**
 * What a file edit changed, from its structured result (the same live and in a
 * transcript): `structuredPatch` for Edit and Write (empty for a new file,
 * whose `content` it is), the cell's source before and after for NotebookEdit.
 * Undefined for other tools, and when the result doesn't say.
 */
function changeMade(tool: string, toolResult: unknown): FileDiff | undefined {
  const r = obj(toolResult);
  if (tool === "NotebookEdit") {
    const path = str(r.notebook_path);
    if (!path || str(r.error)) return undefined;
    const mode = r.edit_mode === "insert" || r.edit_mode === "delete" ? r.edit_mode : "replace";
    const after = mode === "delete" ? "" : (str(r.new_source) ?? "");
    const before = mode === "insert" ? "" : str(r.old_source);
    if (before === undefined) return undefined;
    return textChange(path, before, after, { header: cellHeader(mode, str(r.cell_id)) });
  }
  if (tool !== "Edit" && tool !== "MultiEdit" && tool !== "Write") return undefined;
  const path = str(r.filePath);
  if (!path) return undefined;
  if (r.type === "create") return textChange(path, null, str(r.content) ?? "");
  const patch = arr(r.structuredPatch)
    .map(obj)
    .map((h): PatchHunk => ({
      oldStart: typeof h.oldStart === "number" ? h.oldStart : 1,
      newStart: typeof h.newStart === "number" ? h.newStart : 1,
      lines: arr(h.lines).filter((l): l is string => typeof l === "string"),
    }));
  if (patch.length) return patchChange(path, patch);
  // No patch: nothing changed, or Claude Code left it out.
  const original = str(r.originalFile);
  const content = str(r.content);
  if (original !== undefined && content !== undefined) return textChange(path, original, content);
  const before = str(r.oldString);
  const after = str(r.newString);
  return before !== undefined && after !== undefined ? textChange(path, before, after, { numbered: false }) : undefined;
}

/** What "Always allow" would add, for the prompt's label; undefined when nothing is suggested. */
function alwaysLabel(suggestions: unknown[]): string | undefined {
  const rules = suggestions
    .map(obj)
    .filter((s) => s.type === "addRules" && s.behavior === "allow")
    .flatMap((s) => arr(s.rules).map(obj))
    .map((r) => str(r.ruleContent) ?? str(r.toolName))
    .filter((r): r is string => !!r);
  if (rules.length) return rules.join(", ");
  const dirs = suggestions
    .map(obj)
    .filter((s) => s.type === "addDirectories")
    .flatMap((s) => arr(s.directories).filter((d): d is string => typeof d === "string"));
  return dirs.length ? dirs.join(", ") : undefined;
}

/** What a permission rule's path would take as a pattern, not as a name. */
const GLOB = /[*?[\]{}!\\]/;

/**
 * What "always" on a file edit grants, for the session. Claude Code suggests
 * turning on accept-edits and adding the file's folder; accept-edits lets
 * edits through in every folder it works in, Koda's data and its plans' files
 * included (checked in 2.1.354). So Koda grants a rule for that folder alone,
 * which is what the button says. Null when no folder is suggested (the file is
 * in one of its own), or its name can't be a rule: then "always" isn't offered.
 */
function sessionEdits(suggestions: unknown[]): { folder: string; suggestions: unknown[] } | null {
  const folders = suggestions
    .map(obj)
    .filter((s) => s.type === "addDirectories")
    .flatMap((s) => arr(s.directories).filter((d): d is string => typeof d === "string"));
  if (!folders.length || folders.some((f) => !f.startsWith("/") || GLOB.test(f))) return null;
  // An Edit rule covers Write and NotebookEdit too; `//` starts an absolute path.
  const rules = folders.map((f) => ({ toolName: "Edit", ruleContent: `/${f.replace(/\/+$/, "")}/**` }));
  return {
    folder: folders.join(", "),
    suggestions: [{ type: "addRules", rules, behavior: "allow", destination: "session" }],
  };
}

/** End whatever was in flight: streaming text stops, open prompts are cancelled, tools stop. */
function settle(s: State, tools: ToolState | null, now: number): State {
  return mapItems(s, (i) => {
    if (i.kind === "text" && i.streaming) return { ...i, streaming: false };
    if ((i.kind === "permission" || i.kind === "question") && i.state === "asking") return { ...i, state: "cancelled" };
    if (tools && i.kind === "tool" && (i.state === "preparing" || i.state === "running"))
      return { ...i, state: tools, durationMs: i.startedAt !== undefined ? now - i.startedAt : undefined };
    if (tools && i.kind === "command" && i.state === "running") return { ...i, state: "failed" };
    return i;
  });
}

function addError(s: State, message: string): State {
  const [next, id] = newId(s, "e");
  const item: ErrorItem = { kind: "error", id, message };
  return withWire(push(next, item), { turnEnded: true });
}

/** An error that isn't the turn's end (e.g. a model switch refused), so the turn's own still shows. */
function pushError(s: State, message: string): State {
  const [next, id] = newId(s, "e");
  return push(next, { kind: "error", id, message });
}

/** The command this turn runs, if any (done or not: its output may come after it failed). */
function turnCommand(s: State): CommandItem | undefined {
  const id = s.wire.command;
  return id ? s.conversation.items.find((i): i is CommandItem => i.kind === "command" && i.id === id) : undefined;
}

/** The command in progress, if any. */
function runningCommand(s: State): CommandItem | undefined {
  const command = turnCommand(s);
  return command?.state === "running" ? command : undefined;
}

function updateCommand(s: State, command: CommandItem, patch: Partial<CommandItem>): State {
  return mapItems(s, (i) => (i === command ? { ...command, ...patch } : i));
}

/** What a command printed, as Claude Code wraps it in a message or a transcript. */
const COMMAND_OUTPUT = /^<local-command-(stdout|stderr)>([\s\S]*)<\/local-command-\1>$/;
/** A command as a transcript records it. */
const COMMAND_RUN = /<command-name>\/?([^<]*)<\/command-name>[\s\S]*?(?:<command-args>([\s\S]*?)<\/command-args>)?$/;

/**
 * A command's output, from a transcript: it belongs to the last command that
 * has none yet. `/compact` says only "Compacted" when it worked (its marker
 * says more), and why when it didn't.
 */
function historyOutput(s: State, kind: string, text: string): State {
  const command = [...s.conversation.items]
    .reverse()
    .find((i): i is CommandItem => i.kind === "command" && i.output === undefined);
  if (!command) return s;
  const output = text.trim();
  // A compaction that worked says only "Compacted"; one that didn't, why (e.g. "Not enough messages to compact.").
  if (command.name === "compact")
    return !output || /^Compacted\b/.test(output) ? s : updateCommand(s, command, { output, state: "failed" });
  return updateCommand(s, command, { output, ...(kind === "stderr" ? { state: "failed" } : {}) });
}

/** A command from a transcript, done. A `/compact`'s marker comes before it there: it goes after, as it did live. */
function historyCommand(s: State, name: string, args: string): State {
  const [next, id] = newId(s, "c");
  const item: CommandItem = { kind: "command", id, name, args: args.trim(), state: "done" };
  const items = next.conversation.items;
  const last = items[items.length - 1];
  if (name === "compact" && last?.kind === "compacted" && !last.auto)
    return withConversation(next, { items: [...items.slice(0, -1), item, last] });
  return push(next, item);
}

function addInterrupted(s: State): State {
  const [next, id] = newId(s, "i");
  return withWire(push(next, { kind: "interrupted", id }), { turnEnded: true });
}

// --- Actions out ---------------------------------------------------------

/**
 * A message's content as Claude Code takes it: the text alone, or with
 * attachments, content blocks: each image (with its path, when it has one),
 * then each file's or folder's path, then the text (images before text, as the
 * API suggests). Claude Code fits large images to the API itself.
 */
export function messageBlocks(text: string, attachments: readonly Attachment[] = []): string | Json[] {
  text = asWords(text);
  if (!attachments.length) return text;
  const blocks: Json[] = [];
  for (const a of attachments) {
    if (a.kind === "image") {
      blocks.push({ type: "image", source: { type: "base64", media_type: a.mediaType, data: a.data } });
      if (a.path) blocks.push({ type: "text", text: attachedLine("image", a.path) });
    } else blocks.push({ type: "text", text: attachedLine(a.dir ? "folder" : "file", a.path) });
  }
  if (text.trim()) blocks.push({ type: "text", text });
  return blocks;
}

/**
 * A message is never one of Claude Code's commands: those run only from the
 * bar's menu (`runCommand`). Claude Code takes a message that starts with
 * `/name` as the command `name` (`/color`, `/config` change its settings), but
 * not with a space before it: then Claude reads it, as words (checked in 2.1.353).
 */
const asWords = (text: string) => (text.startsWith("/") ? ` ${text}` : text);

/**
 * The user's words and attachments in a message's content (what
 * `messageBlocks` makes, as a transcript or a recording holds it). Text blocks
 * that aren't attachments are joined; an image shows as itself.
 */
export function messageContent(content: unknown): { texts: string[]; attachments: Attachment[] } {
  if (typeof content === "string") return { texts: [content], attachments: [] };
  const texts: string[] = [];
  const attachments: Attachment[] = [];
  for (const block of arr(content).map(obj)) {
    if (block.type === "image") {
      const source = obj(block.source);
      const data = str(source.data);
      if (source.type === "base64" && data)
        attachments.push({ kind: "image", mediaType: str(source.media_type) ?? "image/png", data });
    } else if (block.type === "text") {
      const text = str(block.text) ?? "";
      const attached = ATTACHED.exec(text);
      const last = attachments[attachments.length - 1];
      if (!attached) texts.push(text);
      else if (attached[1] !== "image")
        attachments.push({ kind: "file", path: attached[2], ...(attached[1] === "folder" ? { dir: true } : {}) });
      else if (last?.kind === "image" && !last.path)
        attachments[attachments.length - 1] = { ...last, path: attached[2] };
    }
  }
  return { texts, attachments };
}

/**
 * The user sends a message, with any attachments. Claude Code queues it if a
 * turn is in progress. `shown` is what the conversation shows instead of
 * `text`, for a plan's message (its body and sender, not its envelope).
 */
export function sendMessage(
  s: State,
  text: string,
  now: number,
  opts: { shown?: Pick<UserItem, "text" | "from">; attachments?: readonly Attachment[] } = {},
): Step {
  const [next, id] = newId(s, "u");
  const attachments = opts.attachments?.length ? { attachments: [...opts.attachments] } : {};
  let state = push(next, { kind: "user", id, text, ...attachments, ...opts.shown });
  if (state.conversation.status !== "working") {
    state = withConversation(state, { status: "working", turn: { startedAt: now, activity: "requesting" } });
    state = withWire(state, { interrupting: false, turnEnded: false });
  }
  const line = JSON.stringify({
    type: "user",
    message: { role: "user", content: messageBlocks(text, opts.attachments) },
    parent_tool_use_id: null,
    session_id: s.conversation.sessionId ?? "",
  });
  return { state, lines: [line] };
}

/** Koda's own prompt for sending the user's words as their approval, in place of the command's. */
export function askApproval(s: State, requestId: string, approval: ApprovalAsk): State {
  return mapItems(s, (i) =>
    i.kind === "permission" && i.id === requestId ? { ...i, approval, always: undefined } : i,
  );
}

/**
 * The user answers a permission prompt, or Koda refuses it without asking
 * (`refused`: why). Nothing is written if it's no longer asking.
 */
export function answerPermission(s: State, requestId: string, answer: Answer, now: number, refused?: string): Step {
  const prompt = s.conversation.items.find(
    (i): i is PermissionItem => i.kind === "permission" && i.id === requestId && i.state === "asking",
  );
  if (!prompt) return { state: s, lines: [] };
  const states: Record<Answer, PermissionState> = { allow: "allowed", always: "always", deny: "denied" };
  let state = mapItems(s, (i) => {
    if (i === prompt) return { ...prompt, state: states[answer], ...(refused ? { refused } : {}) };
    if (i.kind === "tool" && i.id === prompt.toolUseId)
      return answer === "deny" ? { ...i, state: "denied" } : { ...i, startedAt: now };
    return i;
  });
  if (!pending(state.conversation).length) state = setActivity(state, answer === "deny" ? "requesting" : "tool");

  const response =
    answer === "deny"
      ? { behavior: "deny", message: refused ?? DENIED }
      : answer === "always"
        ? {
            behavior: "allow",
            updatedInput: prompt.input,
            updatedPermissions: s.wire.suggestions[requestId] ?? [],
          }
        : { behavior: "allow", updatedInput: prompt.input };
  const line = JSON.stringify({
    type: "control_response",
    response: { subtype: "success", request_id: requestId, response },
  });
  return { state, lines: [line] };
}

/**
 * The user answers a question's card: an answer for each of its questions, in
 * order (an option's label, several joined with ", ", or their own words), or
 * null to skip it. Nothing is written if it's no longer asking.
 */
export function answerQuestion(s: State, id: string, answers: readonly string[] | null): Step {
  const asked = s.wire.questions[id];
  const item = s.conversation.items.find(
    (i): i is QuestionItem => i.kind === "question" && i.id === id && i.state === "asking",
  );
  if (!asked || !item) return { state: s, lines: [] };
  const answered: QuestionItem = answers
    ? { ...item, state: "answered", questions: item.questions.map((q, n) => ({ ...q, answer: answers[n] ?? "" })) }
    : { ...item, state: "skipped" };
  let state = mapItems(s, (i) => (i === item ? answered : i));
  if (!pending(state.conversation).length) state = setActivity(state, "requesting");
  const response = answers
    ? {
        behavior: "allow",
        updatedInput: {
          ...asked.input,
          answers: Object.fromEntries(answered.questions.map((q) => [q.text, q.answer])),
        },
      }
    : { behavior: "deny", message: SKIPPED };
  const line = JSON.stringify({
    type: "control_response",
    response: { subtype: "success", request_id: asked.requestId, response },
  });
  return { state, lines: [line] };
}

/** The user stops the turn. Claude Code ends it with a result; nothing is written when idle. */
export function interrupt(s: State): Step {
  if (s.conversation.status !== "working" || s.wire.interrupting) return { state: s, lines: [] };
  const [next, id] = newId(s, "koda-interrupt-");
  const line = JSON.stringify({ type: "control_request", request_id: id, request: { subtype: "interrupt" } });
  return { state: withWire(next, { interrupting: true }), lines: [line] };
}

/**
 * Ask Claude Code what it offers (its models and commands), as the Agent SDK
 * does first thing. Sent at every start; the answer fills `conversation.claude`.
 */
export function initialize(s: State): Step {
  const [next, id] = newId(s, "koda-init-");
  const line = JSON.stringify({ type: "control_request", request_id: id, request: { subtype: "initialize" } });
  return { state: withWire(next, { pending: { ...next.wire.pending, [id]: { kind: "initialize" } } }), lines: [line] };
}

/**
 * Switch the running Claude to another model (`default`, an alias or an id).
 * It counts from Claude's next request, also mid-turn. Claude Code records it
 * as a `/model` command, which the conversation shows.
 */
export function setModel(s: State, value: string): Step {
  const model = value || "default";
  const [next, id] = newId(s, "koda-model-");
  const line = JSON.stringify({ type: "control_request", request_id: id, request: { subtype: "set_model", model } });
  return {
    state: withWire(next, { pending: { ...next.wire.pending, [id]: { kind: "model", value: model } } }),
    lines: [line],
  };
}

/**
 * Run one of Claude Code's own commands (`compact`, `context`, `usage`): it's
 * sent as a message, `/name args`, and shown as a command with what it
 * prints, not as the user's words.
 */
export function runCommand(s: State, name: string, args: string, now: number): Step {
  const [next, id] = newId(s, "c");
  let state = withWire(push(next, { kind: "command", id, name, args: args.trim(), state: "running" }), {
    command: id,
  });
  if (state.conversation.status !== "working") {
    state = withConversation(state, { status: "working", turn: { startedAt: now, activity: "requesting" } });
    state = withWire(state, { interrupting: false, turnEnded: false });
  }
  const line = JSON.stringify({
    type: "user",
    message: { role: "user", content: args.trim() ? `/${name} ${args.trim()}` : `/${name}` },
    parent_tool_use_id: null,
    session_id: s.conversation.sessionId ?? "",
  });
  return { state, lines: [line] };
}

/** Claude's process is up: it takes messages. `version` is its Claude Code's, as far as the app knows. */
export function started(s: State, version: string | null = null): State {
  s = withWire(s, { version, unreadable: false });
  return s.conversation.status === "off" ? withConversation(s, { status: "idle", costUsd: 0 }) : s;
}

/**
 * Claude's process ended. Stopped by us (`killed`), it's quiet; otherwise,
 * mid-turn or failing, the conversation shows why.
 */
export function exited(s: State, exit: { code: number | null; killed: boolean; stderr: string }, now: number): State {
  const wasWorking = s.conversation.status === "working";
  let state = settle(s, "interrupted", now);
  if (!exit.killed && (wasWorking || (exit.code ?? 0) !== 0)) {
    const why = exit.stderr.trim().split("\n").slice(-3).join("\n");
    state = addError(state, `Claude stopped (exit code ${exit.code ?? "none"})${why ? `: ${why}` : "."}`);
  }
  return withWire(withConversation(state, { status: "off", turn: null }), { message: null, interrupting: false });
}

/** Claude couldn't be started (e.g. it isn't installed): the conversation says so. */
export function couldNotStart(s: State, message: string): State {
  return addError(withConversation(s, { status: "off", turn: null }), `Couldn't start Claude: ${message}`);
}

// --- The log -------------------------------------------------------------

/** An error's words in the log, cut: they say why something stopped. */
const cut = (v: unknown, max = 200) => (str(v) ?? "").trim().slice(0, max);
const words = (...parts: (string | false | undefined)[]) => parts.filter(Boolean).join(" ");

/**
 * One of Claude's lines for the pipe's log (log.ts), or null for the many that
 * say nothing about a stall (streamed text). Kinds, ids and states only:
 * never what was said, a tool's input or its output.
 */
export function traceOut(line: string): string | null {
  const m = parse(line);
  if (!m) return `< not JSON, ${line.length} characters`;
  const request = obj(m.request);
  const response = obj(m.response);
  const blocks = arr(obj(m.message).content).map(obj);
  const sub = m.parent_tool_use_id ? "(subagent)" : undefined;
  switch (m.type) {
    case "stream_event": {
      const e = obj(m.event);
      return e.type === "message_start" || e.type === "message_stop" ? words("<", str(e.type), sub) : null;
    }
    case "control_request":
      return words(
        "< control_request",
        str(m.request_id),
        str(request.subtype),
        str(request.tool_name),
        str(request.tool_use_id),
      );
    case "control_cancel_request":
      return words("< control_cancel_request", str(m.request_id));
    case "control_response":
      return words("< control_response", str(response.request_id), str(response.subtype), cut(response.error));
    case "assistant":
      return words(
        "< assistant",
        sub,
        ...blocks.map((b) => (b.type === "tool_use" ? `tool_use:${str(b.name)}:${str(b.id)}` : str(b.type))),
        !!m.error && `error: ${cut(m.error)}`,
      );
    case "user":
      return words(
        "< user",
        sub,
        ...blocks.map((b) =>
          b.type === "tool_result" ? `tool_result:${str(b.tool_use_id)}${b.is_error ? ":error" : ""}` : str(b.type),
        ),
      );
    case "result":
      return words(
        "< result",
        str(m.subtype),
        str(m.terminal_reason),
        m.is_error === true && `error: ${cut(m.result)}`,
      );
    case "system":
      return m.subtype === "thinking_tokens"
        ? null
        : words("< system", str(m.subtype), str(m.status), str(m.session_id), str(m.claude_code_version));
    default:
      return words("<", str(m.type));
  }
}

/** One of our lines to Claude, for the log: a message only by its length. */
export function traceIn(line: string): string {
  const m = parse(line) ?? {};
  const request = obj(m.request);
  const response = obj(m.response);
  const answer = obj(response.response);
  if (m.type === "user") return `> user, ${line.length} characters`;
  if (m.type === "control_request")
    return words("> control_request", str(m.request_id), str(request.subtype), str(request.model));
  return words(
    "> control_response",
    str(response.request_id),
    str(answer.behavior) ?? str(response.subtype),
    !!answer.updatedPermissions && "always",
  );
}

// --- Lines in ------------------------------------------------------------

/**
 * One of Claude's stdout lines. Kinds of line it doesn't know are ignored:
 * Claude Code adds new ones all the time. One it should know but can't read
 * means the format changed, which the conversation says, once per run.
 */
export function receive(s: State, line: string, now: number): Step {
  if (!line.trim()) return { state: s, lines: [] };
  const m = parse(line);
  if (!m || !readable(m)) s = formatChanged(s);
  // What can still be read of it counts: a request gets its answer, a turn its end.
  return m ? apply(s, m, now, false) : { state: s, lines: [] };
}

/** Whether a line has what Koda reads from its kind, without which something would go missing unsaid. */
function readable(m: Json): boolean {
  if (typeof m.type !== "string") return false;
  if (m.parent_tool_use_id) return true;
  const content = obj(m.message).content;
  const request = obj(m.request);
  switch (m.type) {
    case "system":
      return m.subtype !== "init" || !!str(m.session_id);
    case "stream_event":
      return !!str(obj(m.event).type);
    case "assistant":
      return Array.isArray(content);
    case "user":
      return Array.isArray(content) || typeof content === "string";
    case "control_request":
      return (
        !!str(m.request_id) &&
        !!str(request.subtype) &&
        (request.subtype !== "can_use_tool" || (!!str(request.tool_name) && !!str(request.tool_use_id)))
      );
    default:
      return true;
  }
}

function formatChanged(s: State): State {
  if (s.wire.unreadable) return s;
  const running = s.wire.version ? `Claude Code ${s.wire.version}` : "a Claude Code whose version it couldn't read";
  return pushError(
    withWire(s, { unreadable: true }),
    `Koda can't read some of what Claude Code sends: its output format seems to have changed, so parts of this conversation may be missing. You're running ${running}; Koda was last tested with ${CLAUDE_CODE.tested}.`,
  );
}

/**
 * A conversation from Claude Code's transcript of the session (the file
 * `--resume` reads), for showing it again after a restart: its messages go
 * through the same code as the live stream.
 */
export function fromTranscript(text: string, sessionId: string): State {
  let s = initialState(emptyConversation(sessionId));
  for (const line of text.split("\n")) {
    const m = parse(line);
    if (!m) continue;
    const command = m.type === "system" && (m.subtype === "local_command" || m.subtype === "compact_boundary");
    if (m.type !== "user" && m.type !== "assistant" && !command) continue;
    if (m.isSidechain || m.isMeta || m.isCompactSummary || m.isVisibleInTranscriptOnly) continue;
    const at = Date.parse(str(m.timestamp) ?? "");
    s = apply(s, m, Number.isNaN(at) ? 0 : at, true).state;
  }
  s = settle(s, "interrupted", 0);
  // A question Koda closed on has no result: it still says what was asked.
  for (const i of s.conversation.items) {
    if (i.kind !== "tool" || i.name !== ASK || i.state !== "interrupted") continue;
    const questions = questionsIn(i.input);
    if (questions.length) s = placeQuestion(s, { kind: "question", id: i.id, questions, state: "cancelled" });
  }
  return withConversation(s, { status: "off", turn: null, sessionId, costUsd: 0 });
}

function apply(s: State, m: Json, now: number, fromHistory: boolean): Step {
  // A subagent's own messages: its Task call shows as one tool.
  if (m.parent_tool_use_id) return { state: s, lines: [] };
  switch (m.type) {
    case "system":
      return { state: system(s, m, now, fromHistory), lines: [] };
    case "stream_event":
      return { state: streamEvent(s, obj(m.event)), lines: [] };
    case "assistant":
      return { state: assistant(s, m, now), lines: [] };
    case "user":
      return { state: user(s, m, now, fromHistory), lines: [] };
    case "control_request":
      return controlRequest(s, m);
    case "control_cancel_request": {
      const id = str(m.request_id);
      return {
        state: mapItems(s, (i) =>
          (i.kind === "permission" && i.id === id && i.state === "asking") ||
          (i.kind === "question" && s.wire.questions[i.id]?.requestId === id && i.state === "asking")
            ? { ...i, state: "cancelled" }
            : i,
        ),
        lines: [],
      };
    }
    case "control_response":
      return { state: controlResponse(s, obj(m.response)), lines: [] };
    case "result":
      return { state: result(s, m, now), lines: [] };
    default:
      return { state: s, lines: [] };
  }
}

function system(s: State, m: Json, now: number, fromHistory: boolean): State {
  switch (m.subtype) {
    case "init":
      return withConversation(withWire(s, { version: str(m.claude_code_version) ?? s.wire.version }), {
        sessionId: str(m.session_id) ?? s.conversation.sessionId,
        model: str(m.model) ?? s.conversation.model,
      });
    case "status":
      if (m.status === "compacting") return setActivity(s, "compacting");
      if (m.compact_result === "failed") {
        const why = str(m.compact_error) ?? "it failed";
        const command = runningCommand(s);
        if (command?.name === "compact") return updateCommand(s, command, { state: "failed", output: why });
        return pushError(s, `Couldn't compact the conversation: ${why}`);
      }
      if (m.status !== "requesting") return s;
      // A message sent during the last turn was queued: its turn starts now.
      if (s.conversation.status === "idle") {
        const turn = { startedAt: now, activity: "requesting" as const };
        return withWire(withConversation(s, { status: "working", turn }), { interrupting: false, turnEnded: false });
      }
      return setActivity(s, "requesting");
    case "compact_boundary": {
      const meta = obj(m.compact_metadata ?? m.compactMetadata);
      const num = (v: unknown) => (typeof v === "number" ? v : undefined);
      const [next, id] = newId(s, "k");
      const before = num(meta.pre_tokens ?? meta.preTokens);
      const after = num(meta.post_tokens ?? meta.postTokens);
      return withWire(
        push(next, {
          kind: "compacted",
          id,
          auto: meta.trigger === "auto",
          ...(before !== undefined ? { tokensBefore: before } : {}),
          ...(after !== undefined ? { tokensAfter: after } : {}),
        }),
        { afterCompact: true },
      );
    }
    case "local_command": {
      // A transcript's record of what a command printed.
      const out = COMMAND_OUTPUT.exec((str(m.content) ?? "").trim());
      return fromHistory && out ? historyOutput(s, out[1], out[2]) : s;
    }
    case "permission_denied": {
      const id = str(m.tool_use_id);
      return mapItems(s, (i) => (i.kind === "tool" && i.id === id ? { ...i, state: "denied" } : i));
    }
    default:
      return s;
  }
}

function streamEvent(s: State, e: Json): State {
  const index = typeof e.index === "number" ? e.index : -1;
  const blockId = `${s.wire.message}:${index}`;
  switch (e.type) {
    case "message_start": {
      const message = obj(e.message);
      const model = str(message.model);
      const state = withWire(s, { message: str(message.id) ?? null, afterCompact: false });
      return model && !model.startsWith("<") ? withConversation(state, { model }) : state;
    }
    case "content_block_start": {
      const block = obj(e.content_block);
      if (block.type === "text") {
        const item: TextItem = { kind: "text", id: blockId, text: str(block.text) ?? "", streaming: true };
        return setActivity(push(s, item), "writing");
      }
      if (block.type === "tool_use") {
        const id = str(block.id);
        if (!id || s.conversation.items.some((i) => i.kind === "tool" && i.id === id)) return s;
        const item: ToolItem = { kind: "tool", id, name: str(block.name) ?? "tool", input: {}, state: "preparing" };
        return setActivity(push(s, item), "writing");
      }
      if (block.type === "thinking" || block.type === "redacted_thinking") return setActivity(s, "thinking");
      return s;
    }
    case "content_block_delta": {
      const delta = obj(e.delta);
      if (delta.type !== "text_delta") return s;
      const text = str(delta.text) ?? "";
      return mapItems(s, (i) => (i.kind === "text" && i.id === blockId ? { ...i, text: i.text + text } : i));
    }
    case "content_block_stop":
      return mapItems(s, (i) => (i.kind === "text" && i.id === blockId ? { ...i, streaming: false } : i));
    default:
      return s;
  }
}

function assistant(s: State, m: Json, now: number): State {
  const message = obj(m.message);
  const messageId = str(message.id) ?? "";
  const content = arr(message.content).map(obj);
  // An API error comes as a made-up assistant message.
  if (m.error || m.is_api_error_message) {
    const text = content.map((b) => str(b.text) ?? "").join("\n") || `API error: ${String(m.error)}`;
    return addError(s, text);
  }
  // A command's output comes as a made-up message too.
  if (message.model === "<synthetic>") {
    const text = content
      .map((b) => str(b.text) ?? "")
      .join("\n")
      .trim();
    const command = turnCommand(s);
    // A compaction says what it did with its marker (or its failure, before this), and replays the last output.
    if (command)
      return command.name === "compact" || command.output !== undefined || !text
        ? s
        : updateCommand(s, command, { output: text });
    if (s.wire.afterCompact) return s;
  }
  let state = s;
  const model = str(message.model);
  if (model && !model.startsWith("<")) state = withConversation(state, { model });
  for (const block of content) {
    if (block.type === "text") {
      const text = str(block.text) ?? "";
      const open = [...state.conversation.items]
        .reverse()
        .find((i): i is TextItem => i.kind === "text" && i.id.startsWith(`${messageId}:`) && i.streaming);
      if (open) {
        state = mapItems(state, (i) => (i === open ? { ...open, text, streaming: false } : i));
      } else if (text) {
        const [next, n] = newId(state, "");
        state = push(next, { kind: "text", id: `${messageId}:h${n}`, text, streaming: false });
      }
    } else if (block.type === "tool_use") {
      const id = str(block.id) ?? "";
      const input = obj(block.input);
      if (state.conversation.items.some((i) => i.kind === "tool" && i.id === id)) {
        state = mapItems(state, (i) =>
          i.kind === "tool" && i.id === id
            ? { ...i, input, state: i.state === "preparing" ? "running" : i.state, startedAt: now }
            : i,
        );
      } else {
        state = push(state, {
          kind: "tool",
          id,
          name: str(block.name) ?? "tool",
          input,
          state: "running",
          startedAt: now,
        });
      }
      state = setActivity(state, "tool");
    }
  }
  return state;
}

function user(s: State, m: Json, now: number, fromHistory: boolean): State {
  if (m.isMeta || m.isSynthetic) return s;
  const message = obj(m.message);
  const content = message.content;
  // A command Claude Code ran for us (a model switch) or that we ran, live: what it printed.
  const run = obj(m.local_command_run);
  if (str(run.command)) return commandReplay(s, str(run.command)!, str(run.args) ?? "", content);
  const toolResult = m.tool_use_result ?? m.toolUseResult;
  // The live stream doesn't echo the user's own messages (they're added as sent),
  // so text there is Claude Code's; in a transcript it's what the user wrote.
  let state = s;
  for (const block of arr(content).map(obj)) {
    if (block.type !== "tool_result") continue;
    const id = str(block.tool_use_id);
    const output = resultText(block.content);
    const failed = block.is_error === true;
    const asked = state.conversation.items.find((i): i is ToolItem => i.kind === "tool" && i.id === id);
    if (asked?.name === ASK && (!failed || output === SKIPPED || toolResult === REJECTED)) {
      // From a transcript: live, the question's item is there since it was asked.
      const questions = questionsIn(asked.input, obj(obj(toolResult).answers));
      const how = !failed ? "answered" : output === SKIPPED ? "skipped" : "cancelled";
      if (questions.length) {
        state = setActivity(
          placeQuestion(state, { kind: "question", id: asked.id, questions, state: how }),
          "requesting",
        );
        continue;
      }
    }
    state = mapItems(state, (i) => {
      if (i.kind !== "tool" || i.id !== id) return i;
      let next: ToolState = "done";
      if (failed) {
        if (i.state === "denied" || output === DENIED) next = "denied";
        else if (toolResult === REJECTED) next = "interrupted";
        else next = "failed";
      }
      const change = next === "done" ? changeMade(i.name, toolResult) : undefined;
      return {
        ...i,
        state: next,
        output,
        ...(change ? { change } : {}),
        durationMs: i.startedAt !== undefined && next !== "denied" ? Math.max(0, now - i.startedAt) : undefined,
      };
    });
    state = setActivity(state, "requesting");
  }
  const { texts, attachments } = messageContent(content);
  const words: string[] = [];
  for (const text of texts) {
    if (text.startsWith("[Request interrupted by user")) state = addInterrupted(state);
    else if (/^<(local-)?command-/.test(text.trim())) {
      if (!fromHistory) continue;
      const out = COMMAND_OUTPUT.exec(text.trim());
      const ran = COMMAND_RUN.exec(text.trim());
      if (out) state = historyOutput(state, out[1], out[2]);
      else if (ran) state = historyCommand(state, ran[1], ran[2] ?? "");
    } else if (text.trim()) words.push(text.replace(/^ (?=\/)/, ""));
  }
  if (fromHistory && (words.length || attachments.length)) {
    const [next, id] = newId(state, "u");
    const item: UserItem = { kind: "user", id, text: words.join("\n\n") };
    state = push(next, attachments.length ? { ...item, attachments } : item);
  }
  return state;
}

/**
 * Claude Code's replay of a command's output, live. A model switch (ours, by
 * `setModel`) shows as a command of its own; another command's output goes to
 * it, if it has none yet.
 */
function commandReplay(s: State, name: string, args: string, content: unknown): State {
  const out = COMMAND_OUTPUT.exec(messageContent(content).texts.join("\n").trim());
  const text = out?.[2].trim();
  if (name === "model") {
    const [next, id] = newId(s, "c");
    return push(next, {
      kind: "command",
      id,
      name,
      args: args.trim(),
      state: "done",
      ...(text ? { output: text } : {}),
    });
  }
  const command = runningCommand(s);
  if (!command || command.name !== name || command.name === "compact" || command.output !== undefined || !text)
    return s;
  return updateCommand(s, command, { output: text });
}

/** What Claude Code offers, from its answer to `initialize`. */
function claudeInfo(r: Json): ClaudeInfo {
  const models = arr(r.models)
    .map(obj)
    .flatMap((m) => {
      const value = str(m.value);
      if (!value) return [];
      return [
        {
          value,
          model: str(m.resolvedModel) ?? "",
          name: str(m.displayName) ?? value,
          description: str(m.description) ?? "",
          ...(m.overflow === true ? { more: true } : {}),
        },
      ];
    });
  const commands = arr(r.commands)
    .map((c) => str(obj(c).name))
    .filter((c): c is string => !!c);
  return { models: models.length ? models : FALLBACK_MODELS, commands: arr(r.commands).length ? commands : null };
}

/** Claude Code's answer to one of our control requests. */
function controlResponse(s: State, response: Json): State {
  const id = str(response.request_id) ?? "";
  const pending = s.wire.pending[id];
  if (!pending) return s;
  const rest = { ...s.wire.pending };
  delete rest[id];
  const state = withWire(s, { pending: rest });
  const ok = response.subtype === "success";
  if (pending.kind === "initialize")
    return ok ? withConversation(state, { claude: claudeInfo(obj(response.response)) }) : state;
  if (!ok)
    return pushError(state, `Couldn't switch to ${pending.value}: ${str(response.error) ?? "Claude Code refused"}`);
  const model = str(obj(response.response).model);
  return model ? withConversation(state, { model }) : state;
}

function controlRequest(s: State, m: Json): Step {
  const requestId = str(m.request_id) ?? "";
  const request = obj(m.request);
  if (request.subtype !== "can_use_tool") {
    // Claude Code waits for an answer to every request: say we don't handle it.
    const line = JSON.stringify({
      type: "control_response",
      response: {
        subtype: "error",
        request_id: requestId,
        error: `Koda's assistant doesn't handle ${String(request.subtype)}`,
      },
    });
    return { state: s, lines: [line] };
  }
  let suggestions = arr(request.permission_suggestions);
  const input = obj(request.input);
  const questions = request.tool_name === ASK ? questionsIn(input) : [];
  if (questions.length) {
    const id = str(request.tool_use_id) ?? requestId;
    const state = placeQuestion(s, { kind: "question", id, questions, state: "asking" });
    return {
      state: setActivity(
        withWire(state, { questions: { ...state.wire.questions, [id]: { requestId, input } } }),
        "waiting",
      ),
      lines: [],
    };
  }
  const edit = proposedEdit(str(request.tool_name) ?? "", input);
  const acceptEdits = suggestions.some((s) => obj(s).type === "setMode" && obj(s).mode === "acceptEdits");
  const edits = edit && acceptEdits ? sessionEdits(suggestions) : null;
  if (edit && acceptEdits) suggestions = edits?.suggestions ?? [];
  const item: PermissionItem = {
    kind: "permission",
    id: requestId,
    toolUseId: str(request.tool_use_id) ?? "",
    toolName: str(request.display_name) ?? str(request.tool_name) ?? "tool",
    input,
    ...(edit ? { edit } : {}),
    description: str(request.description),
    blockedPath: str(request.blocked_path),
    always: edits ? edits.folder : alwaysLabel(suggestions),
    ...(edits ? { sessionEdits: true } : {}),
    state: "asking",
  };
  let state = push(s, item);
  state = withWire(state, { suggestions: { ...state.wire.suggestions, [requestId]: suggestions } });
  return { state: setActivity(state, "waiting"), lines: [] };
}

function result(s: State, m: Json, now: number): State {
  const aborted = String(m.terminal_reason ?? "").startsWith("aborted") || (s.wire.interrupting && m.is_error === true);
  let state = settle(s, aborted ? "interrupted" : null, now);
  const command = runningCommand(state);
  if (command) {
    // A command's turn: its result is what it printed (the synthetic message said it already, usually).
    const text = str(m.result)?.trim();
    const output = command.output ?? (command.name !== "compact" && text ? text : undefined);
    state = updateCommand(state, command, {
      state: m.is_error === true ? "failed" : "done",
      ...(output !== undefined ? { output } : {}),
    });
    if (m.is_error === true) state = withWire(state, { turnEnded: true });
  }
  if (aborted && !state.wire.turnEnded) state = addInterrupted(state);
  else if (m.is_error === true && !state.wire.turnEnded) {
    const errors = arr(m.errors).filter((e): e is string => typeof e === "string");
    state = addError(state, str(m.result) || errors.join("\n") || `The turn failed (${String(m.subtype)}).`);
  }
  const cost = typeof m.total_cost_usd === "number" ? m.total_cost_usd : state.conversation.costUsd;
  state = withConversation(state, {
    status: state.conversation.status === "off" ? "off" : "idle",
    turn: null,
    sessionId: str(m.session_id) ?? state.conversation.sessionId,
    costUsd: cost,
  });
  return withWire(state, {
    message: null,
    interrupting: false,
    turnEnded: false,
    suggestions: {},
    questions: {},
    afterCompact: false,
    command: null,
  });
}
