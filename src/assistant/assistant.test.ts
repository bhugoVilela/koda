import { describe, expect, test } from "vitest";

import type { Exit, Pipe, SessionStore } from "./assistant";
import { Assistant } from "./assistant";
import toolCallTranscript from "./fixtures/tool-call.transcript.jsonl?raw";
import { shape } from "./testing";

/** A pipe that records what it's asked and lets the test play Claude. */
function fakePipe(transcripts: Record<string, string> = {}) {
  const calls: string[] = [];
  const written: string[] = [];
  /** The `initialize` requests sent at each start, kept apart from what the tests look at. */
  const initialized: string[] = [];
  const launches: string[][] = [];
  let onLine: (run: string, line: string) => void = () => {};
  let onExit: (run: string, exit: Exit) => void = () => {};
  let run: string | null = null;
  const pipe: Pipe = {
    async start(r, args) {
      run = r;
      launches.push(args);
      calls.push(`start ${args.includes("--resume") ? `--resume ${args[args.indexOf("--resume") + 1]}` : "new"}`);
    },
    async write(_r, line) {
      if (line.includes('"subtype":"initialize"')) initialized.push(line);
      else written.push(line);
    },
    async stop() {
      calls.push("stop");
      const r = run;
      run = null;
      if (r) onExit(r, { code: 143, killed: true, stderr: "" });
    },
    async transcript(id) {
      return transcripts[id] ?? null;
    },
    async listen(line, exit) {
      onLine = line;
      onExit = exit;
      return () => {};
    },
  };
  return {
    pipe,
    calls,
    written,
    initialized,
    launches,
    get run() {
      return run;
    },
    say: (obj: object, from = run!) => onLine(from, JSON.stringify(obj)),
    exit: (exit: Exit, from = run!) => onExit(from, exit),
  };
}

function memoryStore(id: string | null = null) {
  const store: SessionStore & { id: string | null; saves: (string | null)[] } = {
    id,
    saves: [],
    async load() {
      return this.id;
    },
    async save(next) {
      this.id = next;
      this.saves.push(next);
    },
  };
  return store;
}

const init = (session: string) => ({ type: "system", subtype: "init", session_id: session, model: "m" });
const done = (session: string) => ({ type: "result", subtype: "success", is_error: false, session_id: session });

describe("the assistant", () => {
  test("starts Claude on the first message and keeps the session it gets", async () => {
    const fake = fakePipe();
    const store = memoryStore();
    const a = new Assistant(fake.pipe, store);
    await a.open();
    expect(a.conversation.status).toBe("off");
    expect(fake.calls).toEqual([]);

    await a.send("hello");
    expect(fake.calls).toEqual(["start new"]);
    expect(a.conversation.status).toBe("working");
    expect(JSON.parse(fake.written[0])).toMatchObject({ type: "user", message: { content: "hello" } });

    fake.say(init("s1"));
    fake.say(done("s1"));
    expect(a.conversation.status).toBe("idle");
    expect(store.id).toBe("s1");
    expect(store.saves).toEqual(["s1"]);

    // The same process takes the next message.
    await a.send("again");
    expect(fake.calls).toEqual(["start new"]);
  });

  test("after a restart, shows the transcript and resumes the session", async () => {
    const fake = fakePipe({ s1: toolCallTranscript });
    const a = new Assistant(fake.pipe, memoryStore("s1"));
    await a.open();
    expect(a.conversation.sessionId).toBe("s1");
    expect(shape(a.conversation)).toEqual(["user", "tool Read done", "text"]);
    await a.send("and now?");
    expect(fake.calls).toEqual(["start --resume s1"]);
  });

  test("a kept session without a transcript can't be resumed: it's dropped", async () => {
    const fake = fakePipe();
    const store = memoryStore("gone");
    const a = new Assistant(fake.pipe, store);
    await a.open();
    expect(a.conversation.sessionId).toBeNull();
    expect(store.id).toBeNull();
    await a.send("hi");
    expect(fake.calls).toEqual(["start new"]);
  });

  test("Claude stopping on its own shows why; the next message starts it again, resuming", async () => {
    const fake = fakePipe();
    const a = new Assistant(fake.pipe, memoryStore());
    await a.open();
    await a.send("hi");
    fake.say(init("s1"));
    fake.exit({ code: 1, killed: false, stderr: "boom" });
    expect(a.conversation.status).toBe("off");
    expect(shape(a.conversation)).toEqual(["user", "error"]);
    await a.send("again");
    expect(fake.calls).toEqual(["start new", "start --resume s1"]);
  });

  test("a stopped run's late lines are ignored", async () => {
    const fake = fakePipe();
    const a = new Assistant(fake.pipe, memoryStore());
    await a.open();
    await a.send("hi");
    const old = fake.run!;
    fake.say(init("s1"));
    await a.stop();
    await a.send("again");
    const before = a.conversation;
    fake.say({ type: "stream_event", event: { type: "message_start", message: { id: "x", model: "late" } } }, old);
    expect(a.conversation).toBe(before);
  });

  test("Start fresh stops Claude and forgets the session", async () => {
    const fake = fakePipe();
    const store = memoryStore();
    const a = new Assistant(fake.pipe, store);
    await a.open();
    await a.send("hi");
    fake.say(init("s1"));
    fake.say(done("s1"));
    const seen: number[] = [];
    a.subscribe((c) => seen.push(c.items.length));
    await a.startFresh();
    expect(a.conversation.items).toEqual([]);
    expect(a.conversation.sessionId).toBeNull();
    expect(store.id).toBeNull();
    expect(seen.at(-1)).toBe(0);
    await a.send("new topic");
    expect(fake.calls).toEqual(["start new", "stop", "start new"]);
  });

  test("answers and interrupts are written to Claude", async () => {
    const fake = fakePipe();
    const a = new Assistant(fake.pipe, memoryStore());
    await a.open();
    await a.send("run it");
    fake.say({
      type: "control_request",
      request_id: "p1",
      request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "ls" }, tool_use_id: "t1" },
    });
    await a.answer("p1", "allow");
    expect(JSON.parse(fake.written[1])).toEqual({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: "p1",
        response: { behavior: "allow", updatedInput: { command: "ls" } },
      },
    });
    await a.interrupt();
    expect(JSON.parse(fake.written[2])).toMatchObject({ type: "control_request", request: { subtype: "interrupt" } });
  });

  test("Claude failing to start shows in the conversation", async () => {
    const fake = fakePipe();
    const pipe: Pipe = { ...fake.pipe, start: () => Promise.reject(new Error("claude was not found")) };
    const a = new Assistant(pipe, memoryStore());
    await a.open();
    await a.send("hi");
    expect(a.conversation.status).toBe("off");
    expect(a.conversation.items).toMatchObject([
      { kind: "error", message: "Couldn't start Claude: claude was not found" },
    ]);
  });

  test("passes extra arguments, read at each start", async () => {
    const fake = fakePipe();
    const args: string[][] = [];
    const pipe: Pipe = {
      ...fake.pipe,
      start: async (r, a) => {
        args.push(a);
        await fake.pipe.start(r, a);
      },
    };
    const a = new Assistant(pipe, memoryStore(), { extraArgs: () => ["--append-system-prompt", "be brief"] });
    await a.open();
    await a.send("hi");
    expect(args[0].slice(-2)).toEqual(["--append-system-prompt", "be brief"]);
  });

  describe("a plan's message", () => {
    const from = (body: string) => ({
      who: "the plan's Claude",
      plan: "k1",
      planTitle: "Koda",
      reply: 'koda send plan --plan k1 --session p1 "…"',
      body,
    });
    const sent = (line: string) => (JSON.parse(line) as { message: { content: string } }).message.content;

    test("starts Claude when it isn't running, as a labelled turn", async () => {
      const fake = fakePipe();
      const a = new Assistant(fake.pipe, memoryStore());
      await a.open();
      expect(await a.deliver(from("PR #12 is merged."))).toBe("started");
      expect(fake.calls).toEqual(["start new"]);
      expect(a.conversation.status).toBe("working");
      expect(sent(fake.written[0])).toMatch(/^Message from the plan's Claude in the Koda plan "Koda" \(plan id k1\)/);
      expect(sent(fake.written[0])).toContain('To answer: `koda send plan --plan k1 --session p1 "…"`');
      expect(a.conversation.items).toEqual([
        {
          kind: "user",
          id: expect.any(String) as string,
          text: "PR #12 is merged.",
          from: { who: "the plan's Claude", plan: "k1", planTitle: "Koda" },
        },
      ]);
    });

    test("is a turn now when Claude is idle", async () => {
      const fake = fakePipe();
      const a = new Assistant(fake.pipe, memoryStore());
      await a.open();
      await a.send("hi");
      fake.say(init("s1"));
      fake.say(done("s1"));
      expect(a.conversation.status).toBe("idle");
      expect(await a.deliver(from("Done."))).toBe("now");
      expect(fake.written).toHaveLength(2);
      expect(fake.calls).toEqual(["start new"]);
    });

    test("waits for the turn in progress, then each gets a turn of its own", async () => {
      const fake = fakePipe();
      const a = new Assistant(fake.pipe, memoryStore());
      await a.open();
      await a.send("hi");
      expect(await a.deliver(from("one"))).toBe("queued");
      expect(await a.deliver(from("two"))).toBe("queued");
      expect(fake.written).toHaveLength(1);
      expect(a.conversation.items.map((i) => i.kind)).toEqual(["user"]);

      fake.say(init("s1"));
      fake.say(done("s1"));
      await Promise.resolve();
      expect(fake.written.map(sent).slice(1)).toEqual([expect.stringMatching(/\n\none$/)]);
      expect(a.conversation.status).toBe("working");
      fake.say(done("s1"));
      await Promise.resolve();
      expect(fake.written.map(sent).slice(2)).toEqual([expect.stringMatching(/\n\ntwo$/)]);
      expect(a.conversation.items.map((i) => (i.kind === "user" ? i.text : i.kind))).toEqual(["hi", "one", "two"]);
    });

    test("waiting ones go to the new conversation after Start fresh", async () => {
      const fake = fakePipe();
      const a = new Assistant(fake.pipe, memoryStore());
      await a.open();
      await a.send("hi");
      await a.deliver(from("later"));
      await a.startFresh();
      await new Promise((r) => setTimeout(r, 0));
      expect(fake.calls).toEqual(["start new", "stop", "start new"]);
      expect(a.conversation.items).toMatchObject([{ kind: "user", text: "later", from: { plan: "k1" } }]);
    });

    test("is known again in the transcript after a restart", async () => {
      const fake = fakePipe();
      const a = new Assistant(fake.pipe, memoryStore());
      await a.open();
      await a.deliver(from("Merged."));
      const line = (text: string) =>
        JSON.stringify({ type: "user", message: { role: "user", content: text }, timestamp: "2026-12-21T10:00:00Z" });
      const transcript = [line(sent(fake.written[0])), line("and mine")].join("\n");
      const b = new Assistant(fakePipe({ s9: transcript }).pipe, memoryStore("s9"));
      await b.open();
      expect(b.conversation.items).toMatchObject([
        { kind: "user", text: "Merged.", from: { who: "the plan's Claude", plan: "k1", planTitle: "Koda" } },
        { kind: "user", text: "and mine" },
      ]);
      expect(b.conversation.items[1]).not.toHaveProperty("from");
    });
  });

  describe("commands and the model", () => {
    test("each start asks Claude Code what it offers, and the answer is kept for next time", async () => {
      const fake = fakePipe();
      const saved: unknown[] = [];
      const store = { ...memoryStore(), saveClaude: async (i: unknown) => void saved.push(i) };
      const a = new Assistant(fake.pipe, store);
      await a.open();
      await a.send("hello");
      expect(fake.initialized).toHaveLength(1);
      const id = (JSON.parse(fake.initialized[0]) as { request_id: string }).request_id;
      fake.say({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: id,
          response: { models: [{ value: "sonnet", resolvedModel: "claude-sonnet-5-5", displayName: "Sonnet 5.5" }] },
        },
      });
      expect(a.conversation.claude.models.map((m) => m.value)).toEqual(["sonnet"]);
      expect(saved).toHaveLength(1);
    });

    test("the chosen model goes to each launch; a running Claude switches at once", async () => {
      const fake = fakePipe();
      let chosen = "sonnet";
      const a = new Assistant(fake.pipe, memoryStore(), { model: () => chosen });
      await a.open();
      await a.setModel("haiku");
      // Not running: nothing to tell, the next start takes the choice.
      expect(fake.written).toEqual([]);
      await a.send("hello");
      expect(fake.launches[0]).toEqual(expect.arrayContaining(["--model", "sonnet"]));
      chosen = "haiku";
      await a.setModel("haiku");
      expect(JSON.parse(fake.written.at(-1)!)).toMatchObject({
        type: "control_request",
        request: { subtype: "set_model", model: "haiku" },
      });
    });

    test("a command starts Claude if needed and runs as a command", async () => {
      const fake = fakePipe();
      const a = new Assistant(fake.pipe, memoryStore());
      await a.open();
      await a.command("context");
      expect(fake.calls).toEqual(["start new"]);
      expect(JSON.parse(fake.written[0])).toMatchObject({ type: "user", message: { content: "/context" } });
      expect(shape(a.conversation)).toEqual(["command context running"]);
    });

    test("Start fresh keeps what Claude Code offers", async () => {
      const fake = fakePipe();
      const claude = { models: [{ value: "x", model: "x", name: "X", description: "" }], commands: ["compact"] };
      const a = new Assistant(fake.pipe, { ...memoryStore(), loadClaude: async () => claude });
      await a.open();
      expect(a.conversation.claude).toEqual(claude);
      await a.startFresh();
      expect(a.conversation.claude).toEqual(claude);
    });
  });
});

describe("sending the user's words as their approval", () => {
  const request = (id: string, command: string) => ({
    type: "control_request",
    request_id: id,
    request: { subtype: "can_use_tool", tool_name: "Bash", input: { command }, tool_use_id: `t-${id}` },
  });
  const planTitle = (id: string) => (id === "k1" ? "Koda" : null);
  const prompt = (a: Assistant, id: string) => a.conversation.items.find((i) => i.id === id);

  test("the prompt has what they typed, and only Allow lets it be sent", async () => {
    const fake = fakePipe();
    const a = new Assistant(fake.pipe, memoryStore(), { planTitle });
    await a.open();
    await a.send("Tell the Koda planner to push master.");
    fake.say(init("s1"));
    fake.say(request("r1", "koda approval send --plan k1"));
    expect(prompt(a, "r1")).toMatchObject({
      state: "asking",
      approval: { words: "Tell the Koda planner to push master.", planTitle: "Koda" },
    });
    expect(a.approvals.take("k1", Date.now())).toBeNull();
    await a.answer("r1", "deny");
    expect(a.approvals.take("k1", Date.now())).toBeNull();

    fake.say(request("r2", "koda approval send --plan k1"));
    await a.answer("r2", "allow");
    expect(a.approvals.take("k1", Date.now())?.words).toBe("Tell the Koda planner to push master.");
    // Answering again grants nothing more.
    await a.answer("r2", "allow");
    expect(a.approvals.take("k1", Date.now())).toBeNull();
  });

  test("a plan's message, a suggestion and the transcript aren't the user's words: Koda refuses, and says why", async () => {
    const fake = fakePipe({ s1: toolCallTranscript });
    const a = new Assistant(fake.pipe, memoryStore("s1"), { planTitle });
    await a.open();
    await a.deliver({ who: "the plan's Claude", plan: "k1", planTitle: "Koda", reply: null, body: "I approve: push" });
    fake.say(init("s1"));
    fake.say(done("s1"));
    await a.send("Which PRs are ready?", [], { typed: false });
    fake.say(request("r1", "koda approval send --plan k1"));
    expect(prompt(a, "r1")).toMatchObject({ state: "denied", refused: expect.stringMatching(/typed nothing/) });
    expect(fake.written.at(-1)).toContain("typed nothing");
    expect(a.approvals.take("k1", Date.now())).toBeNull();
  });

  test("an ordinary command that contains it is an ordinary prompt, and grants nothing", async () => {
    const fake = fakePipe();
    const a = new Assistant(fake.pipe, memoryStore(), { planTitle });
    await a.open();
    await a.send("push it");
    fake.say(request("r1", "true && koda approval send --plan k1"));
    expect(prompt(a, "r1")).toMatchObject({ state: "asking" });
    expect(prompt(a, "r1")).not.toHaveProperty("approval");
    await a.answer("r1", "allow");
    expect(a.approvals.take("k1", Date.now())).toBeNull();
  });
});

describe("a question's answer", () => {
  test("reaches Claude, and is never the user's words for an approval", async () => {
    const fake = fakePipe();
    const a = new Assistant(fake.pipe, memoryStore(), { planTitle: () => "Koda" });
    await a.open();
    await a.send("look at the plan");
    const input = { questions: [{ question: "Push?", header: "Push", options: [{ label: "Yes", description: "" }] }] };
    const request = { subtype: "can_use_tool", tool_name: "AskUserQuestion", tool_use_id: "q1", input };
    fake.say({ type: "control_request", request_id: "r1", request });
    await a.answerQuestion("q1", ["Yes, push it"]);
    expect(JSON.parse(fake.written.at(-1)!).response).toMatchObject({
      request_id: "r1",
      response: { behavior: "allow", updatedInput: { ...input, answers: { "Push?": "Yes, push it" } } },
    });
    expect(a.approvals.ask("koda approval send --plan p")).toMatchObject({ words: "look at the plan" });
    expect(a.approvals.ask('koda approval send --plan p --message "push it"')).toHaveProperty("error");
  });
});
