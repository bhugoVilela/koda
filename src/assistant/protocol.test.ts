import { describe, expect, test } from "vitest";

import { CLAUDE_CODE } from "../lib/claudeCode";
import apiError from "./fixtures/api-error.jsonl?raw";
import attachmentsTranscript from "./fixtures/attachments.transcript.jsonl?raw";
import attachments from "./fixtures/attachments.jsonl?raw";
import commandsTranscript from "./fixtures/commands.transcript.jsonl?raw";
import commands from "./fixtures/commands.jsonl?raw";
import edits from "./fixtures/edits.jsonl?raw";
import interruptAsking from "./fixtures/interrupt-asking.jsonl?raw";
import interruptTool from "./fixtures/interrupt-tool.jsonl?raw";
import interruptWriting from "./fixtures/interrupt-writing.jsonl?raw";
import permissionAllowed from "./fixtures/permission-allowed.jsonl?raw";
import permissionAlways from "./fixtures/permission-always.jsonl?raw";
import permissionDenied from "./fixtures/permission-denied.jsonl?raw";
import plainReply from "./fixtures/plain-reply.jsonl?raw";
import questionsTranscript from "./fixtures/questions.transcript.jsonl?raw";
import questions from "./fixtures/questions.jsonl?raw";
import resumed from "./fixtures/resumed.jsonl?raw";
import toolCallTranscript from "./fixtures/tool-call.transcript.jsonl?raw";
import toolCall from "./fixtures/tool-call.jsonl?raw";
import type { Attachment, CommandItem, CompactedItem, Conversation, QuestionItem, ToolItem, UserItem } from "./model";
import { asking, pending } from "./model";
import type { State } from "./protocol";
import {
  DENIED,
  SKIPPED,
  answerPermission,
  answerQuestion,
  exited,
  fromTranscript,
  initialState,
  launchArgs,
  messageBlocks,
  messageContent,
  receive,
  runCommand,
  sendMessage,
  setModel,
  started,
  traceIn,
  traceOut,
} from "./protocol";
import { records, replay, shape } from "./testing";

const tools = (c: Conversation) => c.items.filter((i): i is ToolItem => i.kind === "tool");
const texts = (c: Conversation) => c.items.flatMap((i) => (i.kind === "text" ? [i.text] : []));

/** Replay a recording up to (not including) the first record matching `stop`. */
function replayUntil(text: string, stop: (line: string) => boolean) {
  const all = records(text);
  const upTo = all.findIndex((r) => stop(r.line));
  return replay(
    all
      .slice(0, upTo)
      .map((r) => JSON.stringify(r))
      .join("\n"),
  );
}

describe("recorded sessions", () => {
  test("a plain reply streams in, then settles", () => {
    const c = replay(plainReply).conversation;
    expect(shape(c)).toEqual(["user", "text"]);
    expect(c.items[0]).toMatchObject({ kind: "user", text: "Say hi in three words. No tools." });
    expect(texts(c)).toEqual(["Hello there, friend!"]);
    expect(c.sessionId).toMatch(/^8a1ac828-/);
    expect(c.model).toBe("claude-opus-5-5");
    expect(c.costUsd).toBeGreaterThan(0);
    // Stopped at the end of the recording.
    expect(c.status).toBe("off");
    expect(c.turn).toBeNull();
  });

  test("while streaming, the text grows and the turn says it's writing", () => {
    const s = replayUntil(plainReply, (l) => l.includes('"type":"assistant"'));
    const c = s.conversation;
    expect(c.status).toBe("working");
    expect(c.turn?.activity).toBe("writing");
    expect(c.items.at(-1)).toMatchObject({ kind: "text", streaming: true });
    expect((c.items.at(-1) as { text: string }).text.length).toBeGreaterThan(0);
  });

  test("a tool call carries its input, output and duration", () => {
    const c = replay(toolCall).conversation;
    expect(shape(c)).toEqual(["user", "tool Read done", "text"]);
    const [read] = tools(c);
    expect(read.input).toEqual({ file_path: "/koda/assistant/note.txt" });
    expect(read.output).toContain("The secret word is pineapple.");
    expect(read.durationMs).toBeGreaterThanOrEqual(0);
    expect(texts(c)[0]).toContain("pineapple");
  });

  test("a permission prompt sits after its tool call and asks", () => {
    const s = replayUntil(permissionAllowed, (l) => l.includes('"type":"control_response"'));
    const c = s.conversation;
    expect(c.turn?.activity).toBe("waiting");
    expect(shape(c)).toEqual(["user", "tool Bash running", "permission Bash asking"]);
    expect(asking(c)[0]).toMatchObject({
      toolName: "Bash",
      input: { command: "echo hi > out.txt" },
      description: expect.any(String),
      blockedPath: "/koda/assistant/out.txt",
      always: "echo hi *",
    });
  });

  test("allowed, the tool runs and Claude carries on", () => {
    const c = replay(permissionAllowed).conversation;
    expect(shape(c)).toEqual(["user", "tool Bash done", "permission Bash allowed", "text"]);
    expect(tools(c)[0].output).toBe("(Bash completed with no output)");
  });

  test("denied, the tool shows as denied and Claude hears why", () => {
    const c = replay(permissionDenied).conversation;
    expect(shape(c)).toEqual(["user", "tool Bash denied", "permission Bash denied", "text"]);
    expect(tools(c)[0].output).toBe(DENIED);
    expect(tools(c)[0].durationMs).toBeUndefined();
  });

  test("always allowed, the suggested rule is sent back and the next call doesn't ask", () => {
    const all = records(permissionAlways);
    const answer = all.find((r) => r.dir === "in" && r.line.includes("control_response"))!;
    expect(JSON.parse(answer.line).response.response.updatedPermissions).toEqual([
      {
        type: "addRules",
        rules: [{ toolName: "Bash", ruleContent: 'python3 -c "print(6*7)"' }],
        behavior: "allow",
        destination: "localSettings",
      },
    ]);
    const c = replay(permissionAlways).conversation;
    expect(shape(c)).toEqual([
      "user",
      "tool Bash done",
      "permission Bash always",
      "text",
      "user",
      "tool Bash done",
      "text",
    ]);
  });

  test("an interrupt while Claude writes keeps what it wrote, and the next message works", () => {
    const c = replay(interruptWriting).conversation;
    expect(shape(c)).toEqual(["user", "text", "interrupted", "user", "text"]);
    expect(texts(c)[0].length).toBeGreaterThan(40);
  });

  test("an interrupt while a prompt asks cancels the prompt", () => {
    const c = replay(interruptAsking).conversation;
    expect(shape(c)).toEqual(["user", "tool Bash interrupted", "permission Bash cancelled", "interrupted"]);
  });

  test("an interrupt while a tool runs stops it", () => {
    const c = replay(interruptTool).conversation;
    expect(shape(c)).toEqual(["user", "tool Bash interrupted", "interrupted"]);
    expect(tools(c)[0].durationMs).toBeGreaterThan(1000);
  });

  test("an API error shows once, as an error", () => {
    const c = replay(apiError).conversation;
    expect(shape(c)).toEqual(["user", "error"]);
    expect(c.items[1]).toMatchObject({ message: expect.stringContaining("claude-nonexistent-9") });
  });

  test("a transcript gives the conversation back after a restart, and the session resumes from it", () => {
    const sessionId = records(toolCall)
      .map((r) => /"session_id":"([^"]+)"/.exec(r.line)?.[1])
      .find(Boolean)!;
    const history = fromTranscript(toolCallTranscript, sessionId);
    expect(history.conversation.status).toBe("off");
    expect(history.conversation.sessionId).toBe(sessionId);
    expect(shape(history.conversation)).toEqual(["user", "tool Read done", "text"]);
    expect(tools(history.conversation)[0].durationMs).toBeGreaterThan(0);

    const c = replay(resumed, history).conversation;
    expect(c.sessionId).toBe(sessionId);
    expect(shape(c)).toEqual(["user", "tool Read done", "text", "user", "text"]);
    expect(texts(c)[1].toLowerCase()).toContain("pineapple");
  });
});

describe("attachments", () => {
  const sent: Attachment[] = [
    {
      kind: "image",
      mediaType: "image/png",
      data: expect.stringMatching(/^iVBOR/) as unknown as string,
      path: "/koda/assistant/check.png",
    },
    { kind: "file", path: "/koda/assistant/note.txt" },
  ];

  test("an image and a file go with the message; Claude reads the file", () => {
    // replay checks we'd write the recorded line: the image, its path, the file's path, then the words.
    const c = replay(attachments).conversation;
    expect(shape(c)).toEqual(["user image file", "tool Read done", "text"]);
    expect((c.items[0] as UserItem).attachments).toEqual(sent);
    expect((c.items[0] as UserItem).text).toMatch(/^What colour/);
    expect(texts(c)[0].toLowerCase()).toContain("mango");
  });

  test("after a restart, the transcript gives them back, paths and all", () => {
    const c = fromTranscript(attachmentsTranscript, "s1").conversation;
    expect(shape(c)).toEqual(["user image file", "tool Read done", "text"]);
    const user = c.items[0] as UserItem;
    expect(user.attachments).toEqual(sent);
    // Claude Code's own note of where it kept the image is not the user's.
    expect(user.text).toMatch(/^What colour.*One sentence\.$/);
  });

  test("blocks: images first with their paths, then files and folders, then the words", () => {
    const list: Attachment[] = [
      { kind: "file", path: "/a/dir", dir: true },
      { kind: "image", mediaType: "image/jpeg", data: "AAAA" },
      { kind: "image", mediaType: "image/png", data: "BBBB", path: "/a/shot.png" },
      { kind: "file", path: "/a/report [final].pdf" },
    ];
    const blocks = messageBlocks("look", list);
    expect(blocks).toEqual([
      { type: "text", text: "[Attached folder: /a/dir]" },
      { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "AAAA" } },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "BBBB" } },
      { type: "text", text: "[Attached image: /a/shot.png]" },
      { type: "text", text: "[Attached file: /a/report [final].pdf]" },
      { type: "text", text: "look" },
    ]);
    expect(messageContent(blocks)).toEqual({ texts: ["look"], attachments: list });
    // Without words, only the attachments; without attachments, the words as before.
    expect(messageBlocks("  ", list.slice(0, 1))).toEqual([{ type: "text", text: "[Attached folder: /a/dir]" }]);
    expect(messageBlocks("hi")).toBe("hi");
  });

  test("a message of attachments alone is shown, with no words", () => {
    let s = started(initialState());
    s = sendMessage(s, "", 0, { attachments: [{ kind: "file", path: "/a/b.txt" }] }).state;
    expect(s.conversation.items[0]).toEqual({
      kind: "user",
      id: "u1",
      text: "",
      attachments: [{ kind: "file", path: "/a/b.txt" }],
    });
    expect(s.conversation.status).toBe("working");
  });
});

describe("beyond the recordings", () => {
  test("Claude's arguments: headless stream-json, prompts on stdio, resuming when asked", () => {
    const args = launchArgs({ resume: "abc", extra: ["--model", "haiku"] });
    expect(args.slice(0, 1)).toEqual(["-p"]);
    expect(args.join(" ")).toContain("--permission-prompts host --permission-prompt-tool stdio");
    expect(args.join(" ")).toContain("--system-prompt-snapshot off");
    expect(args.slice(-4)).toEqual(["--resume", "abc", "--model", "haiku"]);
    expect(launchArgs()).not.toContain("--resume");
  });

  test("Claude stopping mid-turn shows why, and ends what was in flight", () => {
    let s = started(initialState());
    s = sendMessage(s, "hi", 0).state;
    s = receive(
      s,
      JSON.stringify({ type: "stream_event", event: { type: "message_start", message: { id: "m1" } } }),
      1,
    ).state;
    s = receive(
      s,
      JSON.stringify({
        type: "stream_event",
        event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      }),
      2,
    ).state;
    s = exited(s, { code: 1, killed: false, stderr: "something\nbroke" }, 3);
    expect(s.conversation.status).toBe("off");
    expect(shape(s.conversation)).toEqual(["user", "text", "error"]);
    expect(s.conversation.items[2]).toMatchObject({ message: "Claude stopped (exit code 1): something\nbroke" });
  });

  test("stopped by us while idle, nothing is added", () => {
    const s = exited(started(initialState()), { code: 143, killed: true, stderr: "" }, 0);
    expect(s.conversation.items).toEqual([]);
    expect(s.conversation.status).toBe("off");
  });

  test("a control request it doesn't handle gets an error back, so Claude doesn't wait", () => {
    const step = receive(
      started(initialState()),
      JSON.stringify({ type: "control_request", request_id: "r1", request: { subtype: "elicitation" } }),
      0,
    );
    expect(JSON.parse(step.lines[0])).toEqual({
      type: "control_response",
      response: { subtype: "error", request_id: "r1", error: "Koda's assistant doesn't handle elicitation" },
    });
  });

  test("a message sent during a turn is queued; its turn starts when Claude picks it up", () => {
    let s = sendMessage(started(initialState()), "first", 0).state;
    s = sendMessage(s, "second", 1).state;
    s = receive(s, JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "s1" }), 2).state;
    expect(s.conversation.status).toBe("idle");
    s = receive(s, JSON.stringify({ type: "system", subtype: "status", status: "requesting" }), 3).state;
    expect(s.conversation.status).toBe("working");
    expect(s.conversation.turn).toEqual({ startedAt: 3, activity: "requesting" });
  });

  test("an answer to a prompt that no longer asks writes nothing", () => {
    const s = replay(interruptAsking);
    const cancelled = s.conversation.items.find((i) => i.kind === "permission")!;
    expect(answerPermission(s, cancelled.id, "allow", 0).lines).toEqual([]);
  });

  test("lines of a kind it doesn't know change nothing", () => {
    const s = started(initialState());
    expect(receive(s, JSON.stringify({ type: "something_new" }), 0).state).toBe(s);
  });
});

describe("commands and the model", () => {
  const SHAPE = [
    "user",
    "text",
    "command context done",
    "command model done",
    "user",
    "text",
    "command compact done",
    "compacted",
    "user",
    "text",
  ];

  test("initialize says which models and commands Claude Code has", () => {
    const c = replay(commands).conversation;
    expect(c.claude.models.find((m) => m.value === "sonnet")).toMatchObject({
      model: "claude-sonnet-5-5",
      name: "Sonnet 5.5",
    });
    expect(c.claude.models.some((m) => m.more)).toBe(true);
    expect(c.claude.commands).toEqual(expect.arrayContaining(["compact", "context", "usage", "model", "clear"]));
  });

  test("/context, a model switch and /compact show as commands, not as messages", () => {
    const c = replay(commands).conversation;
    expect(shape(c)).toEqual(SHAPE);
    const [context, model, compact] = c.items.filter((i): i is CommandItem => i.kind === "command");
    expect(context.output).toMatch(/^## Context Usage/);
    expect(model).toMatchObject({ name: "model", args: "sonnet", output: "Set model to `sonnet (claude-sonnet-5-5)`" });
    // A compaction says what it did with its marker, not its "Compacted".
    expect(compact.output).toBeUndefined();
    const marker = c.items.find((i): i is CompactedItem => i.kind === "compacted")!;
    expect(marker.auto).toBe(false);
    expect(marker.tokensBefore).toBeGreaterThan(marker.tokensAfter!);
    expect(c.model).toBe("claude-sonnet-5-5");
    expect(texts(c).at(-1)).toMatch(/Say hi/);
  });

  test("while it compacts, the turn says so", () => {
    const s = replayUntil(commands, (l) => l.includes('"compact_result":"success"'));
    expect(s.conversation.turn?.activity).toBe("compacting");
    expect(s.conversation.items.at(-1)).toMatchObject({ kind: "command", name: "compact", state: "running" });
  });

  test("the transcript gives them back after a restart", () => {
    const c = fromTranscript(commandsTranscript, "s1").conversation;
    expect(shape(c)).toEqual(SHAPE);
    expect((c.items[2] as CommandItem).output).toMatch(/^## Context Usage/);
    expect(c.items[3]).toMatchObject({ kind: "command", name: "model", args: "sonnet" });
  });

  test("a command is sent as Claude Code takes it; a message never runs one", () => {
    const run = runCommand(started(initialState()), "compact", "  keep the PR numbers ", 0);
    expect(JSON.parse(run.lines[0]).message.content).toBe("/compact keep the PR numbers");
    expect(run.state.conversation.items.at(-1)).toMatchObject({ kind: "command", args: "keep the PR numbers" });
    expect(run.state.conversation.status).toBe("working");

    const words = sendMessage(started(initialState()), "/color red", 0);
    expect(JSON.parse(words.lines[0]).message.content).toBe(" /color red");
    expect(words.state.conversation.items.at(-1)).toMatchObject({ kind: "user", text: "/color red" });
    expect(messageBlocks("/x", [{ kind: "file", path: "/a" }]).at(-1)).toEqual({ type: "text", text: " /x" });
  });

  test("a compaction that fails says why once, in its card", () => {
    // As Claude Code 2.1.353 sends it on a new conversation: the failure, then a made-up message, then the result.
    let state = runCommand(started(initialState()), "compact", "", 0).state;
    for (const line of [
      { type: "system", subtype: "status", status: "compacting" },
      {
        type: "system",
        subtype: "status",
        status: null,
        compact_result: "failed",
        compact_error: "Not enough messages to compact.",
      },
      {
        type: "assistant",
        message: {
          model: "<synthetic>",
          id: "x",
          content: [{ type: "text", text: "Not enough messages to compact." }],
        },
      },
      { type: "result", subtype: "success", is_error: false, num_turns: 0, result: "Not enough messages to compact." },
    ])
      state = receive(state, JSON.stringify(line), 0).state;
    expect(shape(state.conversation)).toEqual(["command compact failed"]);
    expect(state.conversation.items[0]).toMatchObject({ output: "Not enough messages to compact." });
    expect(state.conversation.status).toBe("idle");
  });

  test("after a restart, a compaction that failed still says why", () => {
    // As Claude Code 2.1.353's transcript keeps it.
    const transcript = [
      {
        type: "user",
        message: {
          role: "user",
          content:
            "<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args></command-args>",
        },
      },
      {
        type: "system",
        subtype: "local_command",
        content: "<local-command-stdout>Not enough messages to compact.</local-command-stdout>",
      },
    ]
      .map((l) => JSON.stringify(l))
      .join("\n");
    const c = fromTranscript(transcript, "s1").conversation;
    expect(c.items).toEqual([
      expect.objectContaining({
        kind: "command",
        name: "compact",
        state: "failed",
        output: "Not enough messages to compact.",
      }),
    ]);
  });

  test("a model switch Claude Code refuses shows as an error", () => {
    const step = setModel(started(initialState()), "nonsense");
    const id = JSON.parse(step.lines[0]).request_id as string;
    const after = receive(
      step.state,
      JSON.stringify({
        type: "control_response",
        response: { subtype: "error", request_id: id, error: "Model 'nonsense' not found" },
      }),
      0,
    ).state;
    expect(after.conversation.items.at(-1)).toMatchObject({
      kind: "error",
      message: "Couldn't switch to nonsense: Model 'nonsense' not found",
    });
  });

  test("the model goes to the launch, unless it's Claude Code's default", () => {
    expect(launchArgs({ model: "sonnet" })).toEqual(expect.arrayContaining(["--model", "sonnet"]));
    expect(launchArgs({ model: "default" })).not.toContain("--model");
    expect(launchArgs({ model: "" })).not.toContain("--model");
  });
});

describe("always, on a file edit", () => {
  const ask = (suggestions: unknown[], file = "/work/app/a.ts") =>
    receive(
      started(initialState()),
      JSON.stringify({
        type: "control_request",
        request_id: "r1",
        request: {
          subtype: "can_use_tool",
          tool_name: "Edit",
          tool_use_id: "t1",
          input: { file_path: file, old_string: "a", new_string: "b" },
          permission_suggestions: suggestions,
        },
      }),
      0,
    ).state;
  const acceptEdits = { type: "setMode", mode: "acceptEdits", destination: "session" };
  const folder = (d: string) => ({ type: "addDirectories", directories: [d], destination: "session" });

  test("grants edits in that folder alone, not accept-edits everywhere", () => {
    const s = ask([acceptEdits, folder("/work/app")]);
    expect(asking(s.conversation)[0]).toMatchObject({ always: "/work/app", sessionEdits: true });
    const [line] = answerPermission(s, "r1", "always", 0).lines;
    expect(JSON.parse(line).response.response.updatedPermissions).toEqual([
      {
        type: "addRules",
        rules: [{ toolName: "Edit", ruleContent: "//work/app/**" }],
        behavior: "allow",
        destination: "session",
      },
    ]);
  });

  test("isn't offered without a folder, or for one whose name would be a pattern", () => {
    expect(asking(ask([acceptEdits]).conversation)[0].always).toBeUndefined();
    expect(asking(ask([acceptEdits, folder("/work/[id]")]).conversation)[0].always).toBeUndefined();
  });
});

test("the pipe's log says what kinds of lines went by, never what they said", () => {
  const trace = (text: string) =>
    records(text).flatMap((r) => (r.dir === "out" ? traceOut(r.line) : r.dir === "in" ? traceIn(r.line) : null) ?? []);
  const denied = trace(permissionDenied);
  expect(
    denied.filter((l) => /control_(request|response)/.test(l)).map((l) => l.replace(/[0-9a-f-]{36}|toolu_\w+/g, "ID")),
  ).toEqual(expect.arrayContaining(["< control_request ID can_use_tool Bash ID", "> control_response ID deny"]));
  const all = [permissionDenied, toolCall, edits, commands].flatMap(trace).join("\n");
  for (const said of ["out.txt", "pineapple", "FIVE", "note.txt", "hello", "Say hi"]) expect(all).not.toContain(said);
  expect(traceOut("Oops")).toBe("< not JSON, 4 characters");
});

describe("questions", () => {
  const asked = (c: Conversation) => c.items.filter((i): i is QuestionItem => i.kind === "question");
  /** What we answered Claude with, by request. */
  const responses = records(questions)
    .filter((r) => r.dir === "in" && r.line.includes("control_response"))
    .map((r) => JSON.parse(r.line).response.response);

  test("a question takes its call's place and waits, with its options", () => {
    const c = replayUntil(questions, (l) => l.includes('"behavior":"allow"')).conversation;
    expect(shape(c)).toEqual(["user", "question asking"]);
    expect(c.turn?.activity).toBe("waiting");
    expect(pending(c)).toEqual(asked(c));
    // It isn't a permission prompt: nothing that answers those answers it.
    expect(asking(c)).toEqual([]);
    expect(asked(c)[0].questions).toEqual([
      {
        text: "Which colour do you prefer, blue or green?",
        header: "Colour",
        options: [
          { label: "Blue", description: "You prefer blue." },
          { label: "Green", description: "You prefer green." },
        ],
        multi: false,
      },
    ]);
  });

  test("one choice, several, the user's own words, two questions, skipped, interrupted", () => {
    const c = replay(questions).conversation;
    expect(asked(c).map((q) => [q.state, ...q.questions.map((x) => x.answer)])).toEqual([
      ["answered", "Green"],
      ["answered", "Apple, Pear"],
      ["answered", "Neither: Thursday, after lunch"],
      ["answered", "Tea", "Small"],
      ["skipped", undefined],
      ["cancelled", undefined],
    ]);
    expect(tools(c)).toEqual([]);
    expect(responses.map((r) => r.updatedInput?.answers ?? r.message)).toEqual([
      { "Which colour do you prefer, blue or green?": "Green" },
      { "Which fruits do you like?": "Apple, Pear" },
      { "Which day suits you, Monday or Tuesday?": "Neither: Thursday, after lunch" },
      { "Would you like tea or coffee?": "Tea", "Would you like it small or large?": "Small" },
      SKIPPED,
    ]);
    // The input goes back whole.
    expect(responses[0].updatedInput.questions[0].options).toHaveLength(2);
  });

  test("the transcript gives the same cards back after a restart", () => {
    expect(asked(fromTranscript(questionsTranscript, "s").conversation)).toEqual(asked(replay(questions).conversation));
  });

  test("a question Koda closed on shows as not answered", () => {
    const upTo = questionsTranscript.split("\n").findIndex((l) => l.includes('"toolUseResult"'));
    const c = fromTranscript(questionsTranscript.split("\n").slice(0, upTo).join("\n"), "s").conversation;
    expect(shape(c)).toEqual(["user", "question cancelled"]);
  });

  test("an answer goes once, and not after the question ended", () => {
    const s = replayUntil(questions, (l) => l.includes('"behavior":"allow"'));
    const { id } = asked(s.conversation)[0];
    const step = answerQuestion(s, id, ["Blue"]);
    expect(step.lines).toHaveLength(1);
    expect(step.state.conversation.turn?.activity).toBe("requesting");
    expect(answerQuestion(step.state, id, ["Green"]).lines).toEqual([]);
    expect(answerQuestion(replay(questions), id, ["Green"]).lines).toEqual([]);
  });
});

describe("output Koda can't read", () => {
  const errors = (s: State) => s.conversation.items.flatMap((i) => (i.kind === "error" ? [i.message] : []));
  const receiveAll = (s: State, lines: string[]) => lines.reduce((s, l) => receive(s, l, 0).state, s);

  test("is said once, naming the version running and the one last tested", () => {
    const s = receiveAll(started(initialState(), "2.1.400"), ['{"type":"assis', "%%%", '{"no":"type"}']);
    expect(errors(s)).toHaveLength(1);
    expect(errors(s)[0]).toContain("Claude Code 2.1.400");
    expect(errors(s)[0]).toContain(`last tested with ${CLAUDE_CODE.tested}`);
    // A new run says it again.
    expect(errors(receiveAll(started(s, "2.1.401"), ["%%%"]))[1]).toContain("2.1.401");
  });

  test("names the version the session says, over the one read at start", () => {
    const init = JSON.stringify({ type: "system", subtype: "init", session_id: "s", claude_code_version: "2.1.402" });
    expect(errors(receiveAll(started(initialState(), "2.1.400"), [init, "%%%"]))[0]).toContain("2.1.402");
  });

  test("a known kind of line without what Koda reads from it counts", () => {
    for (const line of [
      { type: "assistant", message: { parts: [] } },
      { type: "stream_event", delta: {} },
      { type: "control_request", request_id: "r", request: { subtype: "can_use_tool", tool: "Bash" } },
      { type: "system", subtype: "init", session: "s" },
    ])
      expect(errors(receiveAll(started(initialState()), [JSON.stringify(line)]))).toHaveLength(1);
  });

  test("new kinds of line, empty lines and every recording are fine", () => {
    const fine = ["", '{"type":"keep_alive"}', '{"type":"system","subtype":"brand_new"}'];
    expect(errors(receiveAll(started(initialState()), fine))).toEqual([]);
    const all = import.meta.glob<string>(["./fixtures/*.jsonl", "!./fixtures/*.transcript.jsonl"], {
      query: "?raw",
      import: "default",
      eager: true,
    });
    expect(Object.keys(all).length).toBeGreaterThan(10);
    for (const recording of Object.values(all)) {
      const said = records(recording).flatMap((r) => (r.dir === "out" ? [r.line] : []));
      expect(receiveAll(started(initialState()), said).wire.unreadable).toBe(false);
    }
  });

  test("the turn carries on after it", () => {
    const s = receiveAll(sendMessage(started(initialState()), "hi", 0).state, ["%%%"]);
    expect(s.conversation.status).toBe("working");
  });
});
