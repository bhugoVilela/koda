/**
 * For the assistant's tests: replaying a recorded session through the
 * protocol, summing a conversation up, and cleaning a recording of what
 * mustn't be checked in.
 *
 * A recording is a JSON line per event: `{t, dir, line}`, `t` in ms from the
 * start, `dir` "out" for Claude's stdout, "in" for what we wrote to its stdin,
 * "exit" for its end (`line` is then `{code, killed, stderr}`).
 */
import type { Conversation } from "./model";
import type { Answer, State } from "./protocol";
import {
  answerPermission,
  answerQuestion,
  exited,
  initialize,
  initialState,
  interrupt,
  messageContent,
  receive,
  runCommand,
  sendMessage,
  setModel,
  started,
} from "./protocol";

/** Claude Code's commands the bar runs as commands (the rest go as messages). */
const COMMANDS = /^\/(compact|context|usage)(?:\s+([\s\S]*))?$/;

export interface Record {
  t: number;
  dir: "in" | "out" | "exit";
  line: string;
}

export const records = (text: string): Record[] =>
  text
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Record);

/**
 * Replay a recording as the app would have lived it: what we wrote becomes the
 * user's actions (a message, an answer, an interrupt), what Claude wrote goes
 * through `receive`. Checks we'd have written the same lines.
 */
export function replay(text: string, from: State = initialState()): State {
  let state = started(from);
  /** The recording's request ids → ours, for the answers to them. */
  const requestIds: { [recorded: string]: string } = {};
  for (const r of records(text)) {
    if (r.dir === "out") {
      let line = r.line;
      for (const [recorded, ours] of Object.entries(requestIds))
        if (recorded && line.includes(`"request_id":"${recorded}"`))
          line = line.replace(`"request_id":"${recorded}"`, `"request_id":"${ours}"`);
      state = receive(state, line, r.t).state;
    } else if (r.dir === "exit") {
      state = exited(state, JSON.parse(r.line) as { code: number | null; killed: boolean; stderr: string }, r.t);
    } else {
      const m = JSON.parse(r.line) as {
        type: string;
        message?: { content: unknown };
        request?: { subtype: string; model?: string };
        response?: {
          request_id: string;
          response: { behavior: string; updatedPermissions?: unknown; updatedInput?: unknown };
        };
      };
      let step;
      const command = typeof m.message?.content === "string" ? COMMANDS.exec(m.message.content) : null;
      if (command) step = runCommand(state, command[1], command[2] ?? "", r.t);
      else if (m.type === "user") {
        const { texts, attachments } = messageContent(m.message!.content);
        step = sendMessage(state, texts.join("\n\n"), r.t, { attachments });
      } else if (m.type === "control_request" && m.request?.subtype === "interrupt") step = interrupt(state);
      else if (m.type === "control_request" && m.request?.subtype === "initialize") step = initialize(state);
      else if (m.type === "control_request" && m.request?.subtype === "set_model")
        step = setModel(state, m.request.model ?? "");
      else if (m.type === "control_response" && m.response) {
        const { behavior, updatedPermissions, updatedInput } = m.response.response;
        const requestId = m.response.request_id;
        const question = Object.entries(state.wire.questions).find(([, q]) => q.requestId === requestId)?.[0];
        const answer: Answer = behavior === "deny" ? "deny" : updatedPermissions ? "always" : "allow";
        const answers = (updatedInput as { answers?: { [question: string]: string } } | undefined)?.answers;
        step = question
          ? answerQuestion(state, question, answers ? Object.values(answers) : null)
          : answerPermission(state, requestId, answer, r.t);
      } else continue;
      const wrote = step.lines.map((l) => JSON.parse(l) as unknown);
      const recorded = JSON.parse(r.line) as { request_id?: string };
      // Our control requests' ids are ours to choose: the replay's own go on.
      if (m.type === "control_request") requestIds[recorded.request_id ?? ""] = wroteId(step.lines) ?? "";
      if (m.type === "control_request") delete recorded.request_id;
      for (const w of wrote) if (m.type === "control_request") delete (w as { request_id?: string }).request_id;
      if (JSON.stringify(wrote) !== JSON.stringify([recorded]))
        throw new Error(`replay would write ${JSON.stringify(wrote)}, the recording has ${r.line}`);
      state = step.state;
    }
  }
  return state;
}

function wroteId(lines: string[]): string | undefined {
  return lines.map((l) => (JSON.parse(l) as { request_id?: string }).request_id).find(Boolean);
}

/** The conversation's shape, one string per item, without the reply's words. */
export function shape(c: Conversation): string[] {
  return c.items.map((i) => {
    switch (i.kind) {
      case "user":
        return i.attachments?.length ? `user ${i.attachments.map((a) => a.kind).join(" ")}` : "user";
      case "text":
        return i.streaming ? "text (streaming)" : "text";
      case "tool":
        return `tool ${i.name} ${i.state}`;
      case "permission":
        return `permission ${i.toolName} ${i.state}`;
      case "question":
        return `question ${i.state}`;
      case "interrupted":
        return "interrupted";
      case "error":
        return "error";
      case "command":
        return `command ${i.name} ${i.state}`;
      case "compacted":
        return i.auto ? "compacted (auto)" : "compacted";
    }
  });
}

const DROPPED_SUBTYPES = new Set(["hook_started", "hook_response", "commands_changed"]);
const INIT_KEPT = ["type", "subtype", "session_id", "cwd", "model", "permissionMode", "claude_code_version", "uuid"];

/**
 * `/context`'s output, cut after its totals: below them it lists the user's
 * MCP tools, agents and skills by name.
 */
function scrubContext(v: unknown): unknown {
  if (typeof v === "string") {
    const at = v.indexOf("## Context Usage");
    if (at < 0) return v;
    const totals = v.indexOf("### Estimated usage", at);
    const next = totals < 0 ? -1 : v.indexOf("\n### ", totals + 4);
    if (next < 0) return v;
    const close = /<\/local-command-stdout>\s*$/.exec(v);
    return v.slice(0, next).trimEnd() + "\n\n(Koda's fixture: the rest is cut.)" + (close ? close[0] : "");
  }
  if (Array.isArray(v)) return v.map(scrubContext);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrubContext(x)]));
  return v;
}

/** A compaction's summary retells the system prompt (the user's instructions, their email): only its first line stays. */
const SUMMARY = "This session is being continued from a previous conversation";
function scrubSummary(m: { [k: string]: unknown }): { [k: string]: unknown } {
  const message = m.message as { content?: unknown } | undefined;
  if (typeof message?.content !== "string" || !message.content.startsWith(SUMMARY)) return m;
  return { ...m, message: { ...message, content: `${SUMMARY}. (Koda's fixture: the summary is cut.)` } };
}

/**
 * A recorded line as it may be checked in, or null to leave it out: no hook or
 * command lists (they name the user's skills), no account or rate limits, the
 * init message cut to what the protocol reads, `cwd` replaced, thinking
 * signatures emptied.
 */
export function clean(line: string, cwds: string[]): string | null {
  let m: { [k: string]: unknown };
  try {
    m = JSON.parse(line) as { [k: string]: unknown };
  } catch {
    return null;
  }
  if (m.type === "rate_limit_event" || DROPPED_SUBTYPES.has(m.subtype as string)) return null;
  if (m.type === "system" && m.subtype === "init")
    m = Object.fromEntries(INIT_KEPT.filter((k) => k in m).map((k) => [k, m[k]]));
  // The answer to `initialize` names the user's skills, agents and account: only the models and Claude Code's
  // own commands the bar offers stay.
  const answer = (m.response as { response?: { models?: unknown; commands?: { name?: string }[] } } | undefined)
    ?.response;
  if (m.type === "control_response" && answer?.models) {
    const own = new Set(["compact", "context", "usage", "model", "clear"]);
    m = {
      ...m,
      response: {
        ...(m.response as object),
        response: {
          models: answer.models,
          commands: (answer.commands ?? []).filter((c) => own.has(c.name ?? "")).map((c) => ({ name: c.name })),
        },
      },
    };
  }
  // A command's structured context usage names the user's MCP tools and skills.
  delete m.context_usage;
  let text = JSON.stringify(scrubContext(scrubSummary(m)));
  for (const cwd of cwds) text = text.split(cwd).join("/koda/assistant");
  return text.replace(/"signature":"[^"]*"/g, '"signature":""');
}

/** A transcript line as it may be checked in: only messages, with what `fromTranscript` reads. */
export function cleanTranscriptLine(line: string, cwds: string[]): string | null {
  let m: { [k: string]: unknown };
  try {
    m = JSON.parse(line) as { [k: string]: unknown };
  } catch {
    return null;
  }
  const command = m.type === "system" && (m.subtype === "local_command" || m.subtype === "compact_boundary");
  if (m.type !== "user" && m.type !== "assistant" && !command) return null;
  const kept = [
    "type",
    "subtype",
    "message",
    "content",
    "timestamp",
    "uuid",
    "isMeta",
    "isSidechain",
    "isCompactSummary",
    "isVisibleInTranscriptOnly",
    "toolUseResult",
  ];
  const out = Object.fromEntries(kept.filter((k) => k in m).map((k) => [k, m[k]]));
  const meta = m.compactMetadata as { trigger?: unknown; preTokens?: unknown; postTokens?: unknown } | undefined;
  if (meta) out.compactMetadata = { trigger: meta.trigger, preTokens: meta.preTokens, postTokens: meta.postTokens };
  let text = JSON.stringify(scrubContext(scrubSummary(out)));
  for (const cwd of cwds) text = text.split(cwd).join("/koda/assistant");
  return text.replace(/"signature":"[^"]*"/g, '"signature":""');
}
