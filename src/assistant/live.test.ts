/**
 * The assistant against the real `claude`: a message, a tool call, permission
 * prompts answered each way, interrupts, an error and a resumed session, each
 * through the `Assistant` the app uses, with a Node pipe in place of Rust's.
 *
 * Skipped unless asked for, since it runs Claude (and costs a little):
 *   npm run assistant:live     check the round trips
 *   npm run assistant:record   also write them to fixtures/ (see README.md)
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { describe, expect, test } from "vitest";

import type { Exit, Pipe, SessionStore } from "./assistant";
import { Assistant } from "./assistant";
import type { CommandItem, Conversation, PermissionItem, QuestionItem, TextItem, ToolItem, UserItem } from "./model";
import { asking } from "./model";
import { fromTranscript } from "./protocol";
import type { Record } from "./testing";
import { clean, cleanTranscriptLine, shape } from "./testing";

const LIVE = !!process.env.KODA_ASSISTANT_LIVE;
const RECORD = !!process.env.KODA_ASSISTANT_RECORD;
const FIXTURES = join(import.meta.dirname, "fixtures");

/** Our environment, without what marks a process as a Claude Code or Koda child. */
function cleanEnv() {
  return Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("CLAUDE") && !k.startsWith("KODA_")),
  ) as NodeJS.ProcessEnv;
}

function transcriptFile(sessionId: string): string | null {
  const projects = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects");
  for (const dir of readdirSync(projects)) {
    const file = join(projects, dir, `${sessionId}.jsonl`);
    if (existsSync(file)) return file;
  }
  return null;
}

/** Rust's pipe, in Node: `claude` in `cwd`, every line kept in `log`. */
function nodePipe(cwd: string, log: Record[]): Pipe {
  let child: ChildProcessWithoutNullStreams | null = null;
  let killed = false;
  let onLine: (run: string, line: string) => void = () => {};
  let onExit: (run: string, exit: Exit) => void = () => {};
  const t0 = Date.now();
  const rec = (dir: Record["dir"], line: string) => log.push({ t: Date.now() - t0, dir, line });
  return {
    async start(run, args) {
      killed = false;
      const proc = spawn("claude", args, { cwd, env: cleanEnv() });
      child = proc;
      let stderr = "";
      proc.stderr.on("data", (d) => (stderr += String(d)));
      const lines = createInterface({ input: proc.stdout });
      lines.on("line", (line) => {
        rec("out", line);
        onLine(run, line);
      });
      proc.on("exit", (code) => {
        // Let the last lines through first.
        setTimeout(() => {
          const exit = { code, killed, stderr: stderr.slice(-8192) };
          rec("exit", JSON.stringify(exit));
          onExit(run, exit);
        }, 50);
      });
    },
    async write(_run, line) {
      rec("in", line);
      child?.stdin.write(line + "\n");
    },
    async stop() {
      killed = true;
      child?.kill();
    },
    async transcript(sessionId) {
      const file = transcriptFile(sessionId);
      return file ? readFileSync(file, "utf8") : null;
    },
    async listen(line, exit) {
      onLine = line;
      onExit = exit;
      return () => {};
    },
  };
}

function memoryStore(): SessionStore & { id: string | null } {
  return {
    id: null,
    async load() {
      return this.id;
    },
    async save(id) {
      this.id = id;
    },
  };
}

/** Wait until `pred` holds for the conversation. */
function until(a: Assistant, pred: (c: Conversation) => boolean, ms = 120_000): Promise<Conversation> {
  return new Promise((resolve, reject) => {
    if (pred(a.conversation)) return resolve(a.conversation);
    const timer = setTimeout(() => {
      off();
      reject(new Error(`timed out; conversation: ${JSON.stringify(shape(a.conversation))}`));
    }, ms);
    const off = a.subscribe((c) => {
      if (!pred(c)) return;
      clearTimeout(timer);
      off();
      resolve(c);
    });
  });
}

const idle = (c: Conversation) => c.status === "idle";
/** A 64×32 PNG, a blue and white checkerboard. */
const CHECKERBOARD =
  "iVBORw0KGgoAAAANSUhEUgAAAEAAAAAgCAIAAAAt/+nTAAAAXklEQVR4nO3PsQ0AIAzEQEZhNEZnE1iAFFTOS45Suvgbp7i59vO79aPbIAH0IAH0IAH0oG9AytCqF0D3AuheAN3nA1KGVr0AuhdA9wLoPh+QMrTqBdC9ALoXQPfxgAuukHUAyZKmjAAAAABJRU5ErkJggg==";
const lastText = (c: Conversation) => c.items.filter((i): i is TextItem => i.kind === "text").at(-1)?.text ?? "";
const tools = (c: Conversation) => c.items.filter((i): i is ToolItem => i.kind === "tool");
const prompts = (c: Conversation) => c.items.filter((i): i is PermissionItem => i.kind === "permission");
const questions = (c: Conversation) => c.items.filter((i): i is QuestionItem => i.kind === "question");

interface Scenario {
  assistant: Assistant;
  store: ReturnType<typeof memoryStore>;
  cwd: string;
  log: Record[];
  /** Stop Claude and, when recording, write the session to fixtures/<name>.jsonl. */
  done(): Promise<void>;
}

function scenario(name: string, extraArgs: string[] = [], cwd?: string, store = memoryStore()): Scenario {
  const dir = cwd ?? mkdtempSync(join(tmpdir(), `koda-assistant-${name}-`));
  const log: Record[] = [];
  const assistant = new Assistant(nodePipe(dir, log), store, { extraArgs: () => extraArgs });
  return {
    assistant,
    store,
    cwd: dir,
    log,
    async done() {
      const exited = new Promise<void>((resolve) => {
        if (!log.length || log.at(-1)?.dir === "exit") return resolve();
        const check = setInterval(() => log.at(-1)?.dir === "exit" && (clearInterval(check), resolve()), 20);
      });
      await assistant.close();
      await exited;
      if (!RECORD) return;
      mkdirSync(FIXTURES, { recursive: true });
      const cwds = [realpathSync(dir), dir];
      const lines = log
        .map((r) =>
          r.dir === "out"
            ? { ...r, line: clean(r.line, cwds) }
            : // What we wrote names the folder too, in attachments' paths.
              { ...r, line: cwds.reduce((l, cwd) => l.split(cwd).join("/koda/assistant"), r.line) },
        )
        .filter((r): r is Record => r.line !== null)
        .map((r) => JSON.stringify(r));
      writeFileSync(join(FIXTURES, `${name}.jsonl`), lines.join("\n") + "\n");
    },
  };
}

describe.skipIf(!LIVE).concurrent("the assistant with the real claude", () => {
  test("a plain reply", { timeout: 180_000 }, async () => {
    const s = scenario("plain-reply");
    await s.assistant.open();
    await s.assistant.send("Say hi in three words. No tools.");
    const c = await until(s.assistant, idle);
    expect(shape(c)).toEqual(["user", "text"]);
    expect(c.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(s.store.id).toBe(c.sessionId);
    await s.done();
  });

  test("a tool call, then the session resumed after a restart", { timeout: 300_000 }, async () => {
    const s = scenario("tool-call");
    writeFileSync(join(s.cwd, "note.txt"), "The secret word is pineapple.\n");
    await s.assistant.open();
    await s.assistant.send("Read note.txt with the Read tool and tell me the secret word, in one short sentence.");
    let c = await until(s.assistant, idle);
    expect(tools(c).map((t) => [t.name, t.state])).toEqual([["Read", "done"]]);
    expect(tools(c)[0].output).toContain("pineapple");
    expect(tools(c)[0].durationMs).toBeGreaterThanOrEqual(0);
    expect(lastText(c).toLowerCase()).toContain("pineapple");
    const sessionId = c.sessionId!;
    await s.done();

    // A new Assistant, as after an app restart: the history comes from the transcript.
    const transcript = readFileSync(transcriptFile(sessionId)!, "utf8");
    const r = scenario("resumed", [], s.cwd, s.store);
    await r.assistant.open();
    expect(r.assistant.conversation.sessionId).toBe(sessionId);
    expect(shape(r.assistant.conversation)).toEqual(["user", "tool Read done", "text"]);
    await r.assistant.send("What was the secret word? One word.");
    c = await until(r.assistant, idle);
    expect(c.sessionId).toBe(sessionId);
    expect(shape(c)).toEqual(["user", "tool Read done", "text", "user", "text"]);
    expect(lastText(c).toLowerCase()).toContain("pineapple");
    await r.done();
    if (RECORD) {
      const cwds = [realpathSync(s.cwd), s.cwd];
      const lines = transcript.split("\n").map((l) => cleanTranscriptLine(l, cwds));
      writeFileSync(join(FIXTURES, "tool-call.transcript.jsonl"), lines.filter(Boolean).join("\n") + "\n");
    }
  });

  test("an image and a file, then shown again after a restart", { timeout: 240_000 }, async () => {
    const s = scenario("attachments");
    writeFileSync(join(s.cwd, "note.txt"), "The password is mango.\n");
    await s.assistant.open();
    await s.assistant.send(
      "What colour besides white is in the image, and what's the password in the file? One sentence.",
      [
        { kind: "image", mediaType: "image/png", data: CHECKERBOARD, path: join(s.cwd, "check.png") },
        { kind: "file", path: join(s.cwd, "note.txt") },
      ],
    );
    const c = await until(s.assistant, idle);
    expect(shape(c)[0]).toBe("user image file");
    expect(tools(c).some((t) => t.name === "Read" && String(t.input.file_path).endsWith("note.txt"))).toBe(true);
    expect(lastText(c).toLowerCase()).toMatch(/blue/);
    expect(lastText(c).toLowerCase()).toContain("mango");
    const sessionId = c.sessionId!;
    await s.done();

    const transcript = readFileSync(transcriptFile(sessionId)!, "utf8");
    const user = fromTranscript(transcript, sessionId).conversation.items[0] as UserItem;
    expect(user.text).toContain("What colour");
    expect(user.attachments).toEqual([
      { kind: "image", mediaType: "image/png", data: CHECKERBOARD, path: join(s.cwd, "check.png") },
      { kind: "file", path: join(s.cwd, "note.txt") },
    ]);
    if (RECORD) {
      // Claude Code also names the folder dashed, where it keeps a pasted image.
      const cwds = [realpathSync(s.cwd), s.cwd].flatMap((c) => [c, c.replace(/[^A-Za-z0-9]/g, "-")]);
      const lines = transcript.split("\n").map((l) => cleanTranscriptLine(l, cwds));
      writeFileSync(join(FIXTURES, "attachments.transcript.jsonl"), lines.filter(Boolean).join("\n") + "\n");
    }
  });

  test("a permission prompt allowed", { timeout: 180_000 }, async () => {
    const s = scenario("permission-allowed");
    await s.assistant.open();
    await s.assistant.send("Use the Bash tool to run exactly: echo hi > out.txt  — then say done in one word.");
    let c = await until(s.assistant, (c) => asking(c).length > 0);
    const prompt = asking(c)[0];
    expect(prompt.toolName).toBe("Bash");
    expect(prompt.input.command).toBe("echo hi > out.txt");
    await s.assistant.answer(prompt.id, "allow");
    c = await until(s.assistant, idle);
    expect(shape(c)).toEqual(["user", "tool Bash done", "permission Bash allowed", "text"]);
    expect(readFileSync(join(s.cwd, "out.txt"), "utf8")).toBe("hi\n");
    await s.done();
  });

  test("a permission prompt denied", { timeout: 180_000 }, async () => {
    const s = scenario("permission-denied");
    await s.assistant.open();
    await s.assistant.send(
      "Use the Bash tool to run exactly: echo hi > out.txt  — if it's refused, say refused in one word and don't retry.",
    );
    const c0 = await until(s.assistant, (c) => asking(c).length > 0);
    await s.assistant.answer(asking(c0)[0].id, "deny");
    const c = await until(s.assistant, idle);
    expect(shape(c)).toEqual(["user", "tool Bash denied", "permission Bash denied", "text"]);
    expect(existsSync(join(s.cwd, "out.txt"))).toBe(false);
    await s.done();
  });

  test(
    "file edits: what each would change, what it did, then shown again after a restart",
    { timeout: 300_000 },
    async () => {
      const s = scenario("edits", ["--model", "haiku"]);
      writeFileSync(join(s.cwd, "a.txt"), "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n");
      writeFileSync(join(s.cwd, "b.txt"), "old\nkeep\n");
      writeFileSync(
        join(s.cwd, "n.ipynb"),
        '{"cells":[{"cell_type":"code","id":"c1","metadata":{},"execution_count":null,"outputs":[],"source":["x = 1\\n","print(x)"]}],"metadata":{"language_info":{"name":"python"}},"nbformat":4,"nbformat_minor":5}\n',
      );
      await s.assistant.open();
      await s.assistant.send(
        "Do these with your file tools, in this order, one at a time, and never with Bash: read a.txt, b.txt and n.ipynb; " +
          "with Edit, change 'five' to 'FIVE' in a.txt; with Write, overwrite b.txt with 'new\\nkeep\\n' (two lines); " +
          "with Write, create c.txt with one line, 'hello'; with NotebookEdit (load it with ToolSearch if you need to), " +
          "replace the source of cell c1 with 'x = 2\\nprint(x)'; with Edit, change 'one' to 'ONE' in a.txt: if that's refused, " +
          "don't retry. Then say done in one word.",
      );
      const files = ["a.txt", "b.txt", "c.txt", "n.ipynb", "a.txt"];
      for (const [n, file] of files.entries()) {
        const c = await until(s.assistant, (c) => asking(c).length > 0);
        expect(prompts(c)).toHaveLength(n + 1);
        expect(asking(c)[0].edit?.path).toBe(join(realpathSync(s.cwd), file));
        await s.assistant.answer(asking(c)[0].id, n === files.length - 1 ? "deny" : "allow");
      }
      const c = await until(s.assistant, idle);
      const changes = (c: Conversation) =>
        tools(c)
          .filter((t) => ["Edit", "Write", "NotebookEdit"].includes(t.name))
          .map((t) => [t.name, t.state, t.change?.status, t.change?.additions, t.change?.deletions]);
      expect(changes(c)).toEqual([
        ["Edit", "done", "modified", 1, 1],
        ["Write", "done", "modified", 1, 1],
        ["Write", "done", "added", 1, 0],
        ["NotebookEdit", "done", "modified", 1, 1],
        ["Edit", "denied", undefined, undefined, undefined],
      ]);
      const sessionId = c.sessionId!;
      await s.done();

      const transcript = readFileSync(transcriptFile(sessionId)!, "utf8");
      const history = fromTranscript(transcript, sessionId).conversation;
      expect(tools(history).map((t) => t.change)).toEqual(tools(c).map((t) => t.change));
      if (RECORD) {
        const cwds = [realpathSync(s.cwd), s.cwd];
        const lines = transcript.split("\n").map((l) => cleanTranscriptLine(l, cwds));
        writeFileSync(join(FIXTURES, "edits.transcript.jsonl"), lines.filter(Boolean).join("\n") + "\n");
      }
    },
  );

  test(
    "questions: one, several to pick, the user's own words, two at once, skipped, then shown again after a restart",
    { timeout: 400_000 },
    async () => {
      const s = scenario("questions", ["--permission-mode", "auto", "--model", "sonnet"]);
      await s.assistant.open();
      /** Ask for a question, answer it, and wait for the turn's end. */
      const ask = async (what: string, answers: (q: QuestionItem) => string[] | null) => {
        await s.assistant.send(
          `Use the AskUserQuestion tool once to ask me ${what}. Then say in one short sentence what I answered, or that I didn't.`,
        );
        const c = await until(s.assistant, (c) => questions(c).some((q) => q.state === "asking"));
        const q = questions(c).at(-1)!;
        await s.assistant.answerQuestion(q.id, answers(q));
        await until(s.assistant, idle);
        return questions(s.assistant.conversation).at(-1)!;
      };
      const one = await ask("which colour I prefer, blue or green (one choice)", (q) => [
        q.questions[0].options[1].label,
      ]);
      expect(one.questions).toHaveLength(1);
      expect(one.questions[0]).toMatchObject({ multi: false, answer: one.questions[0].options[1].label });
      const several = await ask("which fruits I like: apple, pear or plum (multiSelect: true)", (q) => [
        q.questions[0].options
          .slice(0, 2)
          .map((o) => o.label)
          .join(", "),
      ]);
      expect(several.questions[0].multi).toBe(true);
      await ask("which day suits me, Monday or Tuesday (one choice)", () => ["Neither: Thursday, after lunch"]);
      expect(lastText(s.assistant.conversation)).toContain("Thursday");
      const two = await ask(
        "two questions in the same call: tea or coffee, and small or large (one choice each)",
        (q) => q.questions.map((x) => x.options[0].label),
      );
      expect(two.questions.map((q) => q.answer)).toEqual(two.questions.map((q) => q.options[0].label));
      const skipped = await ask("cats or dogs (one choice; don't ask again)", () => null);
      expect(skipped.state).toBe("skipped");
      // One an interrupt ends.
      await s.assistant.send("Use the AskUserQuestion tool to ask me: north or south?");
      await until(s.assistant, (c) => questions(c).some((q) => q.state === "asking"));
      await s.assistant.interrupt();
      const c = await until(s.assistant, idle);
      expect(questions(c).map((q) => q.state)).toEqual([
        "answered",
        "answered",
        "answered",
        "answered",
        "skipped",
        "cancelled",
      ]);
      const sessionId = c.sessionId!;
      await s.done();

      const transcript = readFileSync(transcriptFile(sessionId)!, "utf8");
      if (RECORD) {
        const cwds = [realpathSync(s.cwd), s.cwd];
        const lines = transcript.split("\n").map((l) => cleanTranscriptLine(l, cwds));
        writeFileSync(join(FIXTURES, "questions.transcript.jsonl"), lines.filter(Boolean).join("\n") + "\n");
      }
      expect(questions(fromTranscript(transcript, sessionId).conversation)).toEqual(questions(c));
    },
  );

  test("a permission prompt always allowed", { timeout: 240_000 }, async () => {
    // Not a file write: Claude Code asks about writes through a redirect even when a rule allows the command.
    const s = scenario("permission-always");
    await s.assistant.open();
    await s.assistant.send(
      'Use the Bash tool to run exactly: python3 -c "print(6*7)"  — then say the result in one word.',
    );
    const c0 = await until(s.assistant, (c) => asking(c).length > 0);
    expect(asking(c0)[0].always).toBe('python3 -c "print(6*7)"');
    await s.assistant.answer(asking(c0)[0].id, "always");
    await until(s.assistant, idle);
    const settings = JSON.parse(readFileSync(join(s.cwd, ".claude", "settings.local.json"), "utf8")) as {
      permissions: { allow: string[] };
    };
    expect(settings.permissions.allow).toEqual(['Bash(python3 -c "print\\(6*7\\)")']);
    // The same command again: no prompt.
    await s.assistant.send("Run exactly the same Bash command again, then say the result in one word.");
    const c = await until(s.assistant, idle);
    expect(prompts(c).map((p) => p.state)).toEqual(["always"]);
    expect(tools(c).map((t) => t.state)).toEqual(["done", "done"]);
    await s.done();
  });

  test("an interrupt while Claude writes, then another message", { timeout: 180_000 }, async () => {
    const s = scenario("interrupt-writing", ["--model", "haiku"]);
    await s.assistant.open();
    await s.assistant.send("Write a 500-word story about a lighthouse keeper. No tools.");
    await until(s.assistant, (c) => lastText(c).length > 40);
    await s.assistant.interrupt();
    let c = await until(s.assistant, idle);
    expect(shape(c)).toEqual(["user", "text", "interrupted"]);
    await s.assistant.send("Say ok in one word.");
    c = await until(s.assistant, idle);
    expect(shape(c)).toEqual(["user", "text", "interrupted", "user", "text"]);
    await s.done();
  });

  test("an interrupt while a permission prompt asks", { timeout: 180_000 }, async () => {
    const s = scenario("interrupt-asking");
    await s.assistant.open();
    await s.assistant.send("Use the Bash tool to run exactly: echo hi > held.txt");
    await until(s.assistant, (c) => asking(c).length > 0);
    await s.assistant.interrupt();
    const c = await until(s.assistant, idle);
    expect(shape(c)).toEqual(["user", "tool Bash interrupted", "permission Bash cancelled", "interrupted"]);
    await s.done();
  });

  test("an interrupt while a tool runs", { timeout: 180_000 }, async () => {
    const s = scenario("interrupt-tool");
    await s.assistant.open();
    await s.assistant.send("Use the Bash tool to run exactly: sleep 20");
    await until(s.assistant, (c) => tools(c).some((t) => t.state === "running"));
    await new Promise((r) => setTimeout(r, 2000));
    await s.assistant.interrupt();
    const c = await until(s.assistant, idle);
    expect(shape(c)).toEqual(["user", "tool Bash interrupted", "interrupted"]);
    await s.done();
  });

  test(
    "commands: context, a model switch, compact, then shown again after a restart",
    { timeout: 300_000 },
    async () => {
      const s = scenario("commands", ["--model", "haiku"]);
      await s.assistant.open();
      await s.assistant.send("Say hi in three words. No tools.");
      let c = await until(s.assistant, idle);
      // Claude Code said what it offers, when it started.
      expect(c.claude.models.some((m) => m.value === "sonnet")).toBe(true);
      expect(c.claude.commands).toEqual(expect.arrayContaining(["compact", "context", "usage", "model"]));
      await s.assistant.command("context");
      c = await until(s.assistant, idle);
      expect(c.items.at(-1)).toMatchObject({ kind: "command", name: "context", state: "done" });
      expect((c.items.at(-1) as CommandItem).output).toContain("Context Usage");
      // Whichever model `sonnet` stands for today.
      const sonnet = c.claude.models.find((m) => m.value === "sonnet")!.model;
      await s.assistant.setModel("sonnet");
      await until(s.assistant, (c) => c.model === sonnet);
      await s.assistant.send("Which model are you? Only its name.");
      c = await until(s.assistant, (c) => idle(c) && lastText(c).length > 0 && shape(c).length > 5);
      expect(c.model).toBe(sonnet);
      await s.assistant.command("compact");
      await until(s.assistant, idle);
      await s.assistant.send("What was the first thing I asked you? A few words.");
      c = await until(s.assistant, (c) => idle(c) && shape(c).at(-1) === "text");
      expect(lastText(c).toLowerCase()).toMatch(/hi|three words/);
      expect(shape(c)).toEqual([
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
      ]);
      const sessionId = c.sessionId!;
      const live = shape(c);
      await s.done();

      const transcript = readFileSync(transcriptFile(sessionId)!, "utf8");
      const history = fromTranscript(transcript, sessionId).conversation;
      expect(shape(history)).toEqual(live);
      expect((history.items[2] as CommandItem).output).toContain("Context Usage");
      if (RECORD) {
        const cwds = [realpathSync(s.cwd), s.cwd];
        const lines = transcript.split("\n").map((l) => cleanTranscriptLine(l, cwds));
        writeFileSync(join(FIXTURES, "commands.transcript.jsonl"), lines.filter(Boolean).join("\n") + "\n");
      }
    },
  );

  test("an API error", { timeout: 120_000 }, async () => {
    const s = scenario("api-error", ["--model", "claude-nonexistent-9"]);
    await s.assistant.open();
    await s.assistant.send("Say hi.");
    const c = await until(s.assistant, (c) => c.status !== "working");
    expect(shape(c)).toEqual(["user", "error"]);
    expect(c.items[1]).toMatchObject({ kind: "error", message: expect.stringContaining("claude-nonexistent-9") });
    await s.done();
  });
});
