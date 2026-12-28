/**
 * The assistant: one ongoing conversation with a headless Claude, which the UI
 * drives and renders. It keeps the process (through a `Pipe`), the session id
 * (through a `SessionStore`, so the next start resumes it) and the
 * conversation model, which it rebuilds from `protocol.ts` on every line.
 *
 * The UI uses only this class and model.ts.
 */
import { Approvals } from "./approvals";
import type { Incoming } from "./incoming";
import { envelope, withSenders } from "./incoming";
import type { Attachment, ClaudeInfo, Conversation } from "./model";
import { asking, emptyConversation } from "./model";
import type { Answer, State, Step } from "./protocol";
import {
  answerPermission,
  answerQuestion,
  askApproval,
  couldNotStart,
  exited,
  fromTranscript,
  initialize,
  initialState,
  interrupt,
  launchArgs,
  receive,
  runCommand,
  sendMessage,
  setModel,
  started,
  traceIn,
  traceOut,
} from "./protocol";

export interface Exit {
  code: number | null;
  killed: boolean;
  stderr: string;
}

/** A process that takes and gives lines: Rust's `assistant_*` commands in the app, `child_process` in a test. */
export interface Pipe {
  /** Start `claude` with `args` as run `run`, stopping the one running. */
  start(run: string, args: string[]): Promise<void>;
  write(run: string, line: string): Promise<void>;
  /** Stop the running process; its exit is still reported. */
  stop(): Promise<void>;
  /** Claude Code's transcript of a session, or null if it has none. */
  transcript(sessionId: string): Promise<string | null>;
  /** Every run's lines and exits. Returns a function that stops listening. */
  listen(onLine: (run: string, line: string) => void, onExit: (run: string, exit: Exit) => void): Promise<() => void>;
}

/** Where the session id is kept between app runs. */
export interface SessionStore {
  load(): Promise<string | null>;
  save(sessionId: string | null): Promise<void>;
  /** What Claude Code offered last time (models, commands), for before it starts. */
  loadClaude?(): Promise<ClaudeInfo | null>;
  saveClaude?(info: ClaudeInfo): Promise<void>;
}

export interface Options {
  /** More arguments for `claude` at each start (e.g. the role prompt), read when it starts. */
  extraArgs?: () => string[] | Promise<string[]>;
  /** The model the user chose (`--model`), read when it starts; "" or `default` leaves it to Claude Code. */
  model?: () => string;
  now?: () => number;
  /** The installed Claude Code's version, when known, read when it starts. */
  claudeCodeVersion?: () => string | null;
  /** A plan's title, or null when there's no such plan: where the user's approval may go. */
  planTitle?: (id: string) => string | null;
  /** Told what happens on the pipe, for its log (log.ts). */
  log?: (event: string) => void;
}

let runs = 0;

/** What happened to a plan's message: a turn now, a turn that started Claude, or one after the turn in progress. */
export type Delivery = "now" | "started" | "queued";

export class Assistant {
  private state: State = initialState();
  private run: string | null = null;
  private starting: Promise<string> | null = null;
  private savedSession: string | null = null;
  private listeners = new Set<(c: Conversation) => void>();
  /** Plans' messages waiting for the turn in progress to end, oldest first. */
  private queue: Incoming[] = [];
  private unlisten: (() => void) | null = null;
  private readonly now: () => number;
  /** The user's approvals for planners, in their words: what they typed, what they allowed. */
  readonly approvals: Approvals;

  constructor(
    private readonly pipe: Pipe,
    private readonly store: SessionStore,
    private readonly options: Options = {},
  ) {
    this.now = options.now ?? Date.now;
    this.approvals = new Approvals(options.planTitle ?? (() => null));
  }

  get conversation(): Conversation {
    return this.state.conversation;
  }

  /** Call `f` with the conversation on every change. Returns a function that unsubscribes. */
  subscribe(f: (c: Conversation) => void): () => void {
    this.listeners.add(f);
    return () => this.listeners.delete(f);
  }

  /**
   * Load the kept session, with what it said so far from Claude Code's
   * transcript. A session without a transcript can't be resumed: it's dropped.
   * Claude starts with the first message, not here.
   */
  async open(): Promise<void> {
    this.unlisten ??= await this.pipe.listen(
      (run, line) => {
        const mine = run === this.run;
        const trace = this.options.log && traceOut(line);
        if (trace) this.log(mine ? trace : `(ignored, from ${run}) ${trace}`);
        if (mine) this.step(this.approvalPrompts(receive(this.state, line, this.now())));
      },
      (run, exit) => {
        this.log(
          `exit ${run} code ${exit.code ?? "none"}${exit.killed ? " killed" : ""}${run === this.run ? "" : " (ignored)"}` +
            (exit.stderr.trim() ? ` stderr: ${exit.stderr.trim().slice(-500)}` : ""),
        );
        if (run !== this.run) return;
        this.run = null;
        this.set(exited(this.state, exit, this.now()));
      },
    );
    const sessionId = await this.store.load();
    this.savedSession = sessionId;
    const claude = (await this.store.loadClaude?.().catch(() => null)) ?? this.state.conversation.claude;
    const transcript = sessionId ? await this.pipe.transcript(sessionId) : null;
    if (sessionId && transcript !== null) {
      const s = fromTranscript(transcript, sessionId);
      this.state = { ...s, conversation: { ...s.conversation, items: withSenders(s.conversation.items), claude } };
    } else {
      this.state = { ...this.state, conversation: { ...this.state.conversation, claude } };
      if (sessionId) await this.saveSession(null);
    }
    this.emit();
  }

  /**
   * Send the user's message, with any attachments, starting Claude (resuming
   * the session) if it isn't running. `typed`: they typed it, so it may be
   * sent on as their approval; a ready-made one they clicked may not.
   */
  async send(text: string, attachments: readonly Attachment[] = [], { typed = true } = {}): Promise<void> {
    if (!text.trim() && !attachments.length) return;
    let run: string;
    try {
      run = await this.ensureStarted();
    } catch (e) {
      this.set(couldNotStart(this.state, e instanceof Error ? e.message : String(e)));
      return;
    }
    if (typed) this.approvals.heard(text, this.now(), attachments.length);
    await this.write(run, sendMessage(this.state, text, this.now(), { attachments }));
  }

  /**
   * A message from one of Koda's plans (`koda send assistant`), as a turn of
   * its own: now when Claude is idle, by starting it (resuming the session)
   * when it isn't running, and after the turn in progress otherwise, so it
   * never lands in the middle of a reply or a turn the user started.
   */
  async deliver(m: Incoming): Promise<Delivery> {
    const status = this.state.conversation.status;
    if (status === "working" || this.starting || this.queue.length) {
      this.queue.push(m);
      return "queued";
    }
    await this.sendIncoming(m);
    return status === "off" ? "started" : "now";
  }

  private async sendIncoming(m: Incoming) {
    let run: string;
    try {
      run = await this.ensureStarted();
    } catch (e) {
      this.set(couldNotStart(this.state, e instanceof Error ? e.message : String(e)));
      return;
    }
    const from = { who: m.who, plan: m.plan, planTitle: m.planTitle };
    await this.write(run, sendMessage(this.state, envelope(m), this.now(), { shown: { text: m.body.trim(), from } }));
  }

  /** The next queued message, once no turn is in progress. */
  private flush() {
    if (!this.queue.length || this.starting || this.state.conversation.status === "working") return;
    void this.sendIncoming(this.queue.shift()!);
  }

  /**
   * Run one of Claude Code's own commands (`compact`, `context`, `usage`),
   * starting Claude (resuming the session) if it isn't running.
   */
  async command(name: string, args = ""): Promise<void> {
    let run: string;
    try {
      run = await this.ensureStarted();
    } catch (e) {
      this.set(couldNotStart(this.state, e instanceof Error ? e.message : String(e)));
      return;
    }
    await this.write(run, runCommand(this.state, name, args, this.now()));
  }

  /**
   * The user chose another model (the caller keeps the choice, read again at
   * each start through `options.model`). A running Claude switches now, from
   * its next request; one that isn't running starts with it.
   */
  async setModel(value: string): Promise<void> {
    await this.starting?.catch(() => undefined);
    if (this.run) await this.write(this.run, setModel(this.state, value));
  }

  /**
   * Prompts for `koda approval send` just arrived: Koda looks up the user's
   * words and asks about those, or refuses with why there's nothing to ask.
   */
  private approvalPrompts(step: Step): Step {
    for (const p of asking(step.state.conversation)) {
      if (p.approval || p.toolName !== "Bash" || typeof p.input.command !== "string") continue;
      if (this.state.conversation.items.some((i) => i.kind === "permission" && i.id === p.id)) continue;
      const ask = this.approvals.ask(p.input.command);
      if (!ask) continue;
      if ("error" in ask) {
        const refused = answerPermission(step.state, p.id, "deny", this.now(), ask.error);
        step = { state: refused.state, lines: [...step.lines, ...refused.lines] };
      } else step = { ...step, state: askApproval(step.state, p.id, ask) };
    }
    return step;
  }

  /** Answer a permission prompt. */
  async answer(requestId: string, answer: Answer): Promise<void> {
    const approval = asking(this.state.conversation).find((p) => p.id === requestId)?.approval;
    // Before Claude hears yes: its command picks the grant up at once.
    if (this.run && approval && answer !== "deny") this.approvals.grant(approval, this.now());
    const step = this.run ? answerPermission(this.state, requestId, answer, this.now()) : null;
    if (!step?.lines.length)
      this.log(`answer ${answer} to ${requestId} not sent: ${this.run ? "not asking" : "not running"}`);
    if (this.run && step) await this.write(this.run, step);
  }

  /**
   * Answer a question's card, an answer for each of its questions, or null to
   * skip it. Not the user's words for an approval, typed or picked: read
   * without the question, they could say yes to anything.
   */
  async answerQuestion(id: string, answers: readonly string[] | null): Promise<void> {
    const step = this.run ? answerQuestion(this.state, id, answers) : null;
    if (!step?.lines.length) this.log(`answer to ${id} not sent: ${this.run ? "not asking" : "not running"}`);
    if (this.run && step) await this.write(this.run, step);
  }

  /** Stop the current turn; Claude keeps running for the next message. */
  async interrupt(): Promise<void> {
    if (this.run) await this.write(this.run, interrupt(this.state));
  }

  /** Stop Claude, keeping the session to resume. */
  async stop(): Promise<void> {
    await this.starting?.catch(() => undefined);
    if (!this.run) return;
    // From here the old run's events are ignored: its exit is settled now.
    this.run = null;
    await this.pipe.stop();
    this.set(exited(this.state, { code: null, killed: true, stderr: "" }, this.now()));
  }

  /** Forget the conversation: stop Claude and drop the session, so the next message starts a new one. */
  async startFresh(): Promise<void> {
    await this.stop();
    this.run = null;
    this.state = initialState(emptyConversation(null, this.state.conversation.claude));
    this.approvals.forget();
    await this.saveSession(null);
    this.emit();
    // Plans' messages still waiting go to the new conversation.
    this.flush();
  }

  /** Stop listening and stop Claude. */
  async close(): Promise<void> {
    await this.stop();
    this.unlisten?.();
    this.unlisten = null;
  }

  private ensureStarted(): Promise<string> {
    if (this.run) return Promise.resolve(this.run);
    this.starting ??= (async () => {
      const run = `assistant-${++runs}-${this.now()}`;
      const extra = (await this.options.extraArgs?.()) ?? [];
      this.run = run;
      const model = this.options.model?.() ?? null;
      const resume = this.state.conversation.sessionId;
      this.log(`start ${run}${resume ? ` resuming ${resume}` : ""}`);
      try {
        await this.pipe.start(run, launchArgs({ resume: this.state.conversation.sessionId, model, extra }));
      } catch (e) {
        this.log(`start ${run} failed: ${e instanceof Error ? e.message : String(e)}`);
        this.run = null;
        throw e;
      }
      this.set(started(this.state, this.options.claudeCodeVersion?.() ?? null));
      // What this Claude Code offers (models, commands), before the first message.
      await this.write(run, initialize(this.state));
      return run;
    })().finally(() => (this.starting = null));
    return this.starting;
  }

  private async write(run: string, step: Step) {
    this.set(step.state);
    for (const line of step.lines) {
      this.log(traceIn(line));
      try {
        await this.pipe.write(run, line);
      } catch (e) {
        this.log(`write failed: ${e instanceof Error ? e.message : String(e)}`);
        // The process is gone; its exit event says why.
        console.warn("assistant: couldn't write to Claude", e);
        return;
      }
    }
  }

  private step(step: Step) {
    this.set(step.state);
    const run = this.run;
    if (!run) return;
    for (const line of step.lines) {
      this.log(traceIn(line));
      void this.pipe.write(run, line).catch((e) => this.log(`write failed: ${String(e)}`));
    }
  }

  private set(state: State) {
    const before = this.state.conversation;
    this.state = state;
    const sessionId = state.conversation.sessionId;
    if (sessionId && sessionId !== this.savedSession) void this.saveSession(sessionId);
    if (state.conversation.claude !== before.claude) void this.store.saveClaude?.(state.conversation.claude);
    if (state.conversation !== before) this.emit();
    if (before.status === "working" && state.conversation.status !== "working") this.flush();
  }

  private async saveSession(sessionId: string | null) {
    this.savedSession = sessionId;
    await this.store.save(sessionId);
  }

  private log(event: string) {
    this.options.log?.(event);
  }

  private emit() {
    for (const f of this.listeners) f(this.state.conversation);
  }
}
