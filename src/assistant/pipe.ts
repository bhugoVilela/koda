/**
 * The app's `Pipe` and `SessionStore` for the assistant: Rust's dumb process
 * pipe (src-tauri/src/assistant.rs) and a file in `<data>/assistant/`.
 */
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

import { claudeCodeVersion } from "../lib/claudeCode";
import { storeAppend, storeDir, storeRead, storeWrite } from "../lib/native";
import { getState, setPersisted } from "../lib/store";
import type { Exit, Pipe, SessionStore } from "./assistant";
import { Assistant } from "./assistant";
import { pipeLog } from "./log";
import type { ClaudeInfo } from "./model";
import { assistantArgs } from "./role";

const SESSION_FILE = "assistant/session.json";
/** What the installed Claude Code offered last (models, commands), for the bar before Claude starts. */
const CLAUDE_FILE = "assistant/claude.json";

export const tauriPipe: Pipe = {
  start: (run, args) => invoke("assistant_start", { run, args }),
  write: (run, line) => invoke("assistant_write", { run, line }),
  stop: () => invoke<boolean>("assistant_stop").then(() => undefined),
  transcript: (session) => invoke<string | null>("assistant_transcript", { session }),
  async listen(onLine, onExit) {
    const offLine = await listen<{ run: string; line: string }>("assistant-line", (e) =>
      onLine(e.payload.run, e.payload.line),
    );
    const offExit = await listen<Exit & { run: string }>("assistant-exit", (e) => onExit(e.payload.run, e.payload));
    return () => {
      offLine();
      offExit();
    };
  },
};

export const fileSessionStore: SessionStore = {
  async load() {
    const text = await storeRead(SESSION_FILE);
    if (!text) return null;
    try {
      const id: unknown = (JSON.parse(text) as { sessionId?: unknown }).sessionId;
      return typeof id === "string" && id ? id : null;
    } catch {
      return null;
    }
  },
  save: (sessionId) => storeWrite(SESSION_FILE, JSON.stringify({ sessionId }, null, 2) + "\n"),
  async loadClaude() {
    const text = await storeRead(CLAUDE_FILE);
    if (!text) return null;
    try {
      const info = JSON.parse(text) as Partial<ClaudeInfo>;
      if (!Array.isArray(info.models) || !info.models.length) return null;
      return { models: info.models, commands: Array.isArray(info.commands) ? info.commands : null };
    } catch {
      return null;
    }
  },
  saveClaude: (info) => storeWrite(CLAUDE_FILE, JSON.stringify(info, null, 2) + "\n"),
};

let shared: Promise<Assistant> | null = null;
/** The user's instructions the running Claude started with. */
let startedWith = "";

/** The app's one assistant, opened on first use (`options` count only then), as Koda's assistant (role.ts). */
export function appAssistant(options?: ConstructorParameters<typeof Assistant>[2]): Promise<Assistant> {
  shared ??= (async () => {
    const log = pipeLog({ read: storeRead, write: storeWrite, append: storeAppend });
    // A hidden window's timers and frames slow down or stop: worth knowing when a turn seemed to stall.
    const visibility = () => log(`window ${document.visibilityState}`);
    log(`open, window ${document.visibilityState}`);
    document.addEventListener("visibilitychange", visibility);
    const assistant = new Assistant(tauriPipe, fileSessionStore, {
      // Read at each start, so a changed instruction reaches the next one.
      extraArgs: async () => {
        startedWith = getState().p.settings.assistantInstructions;
        return assistantArgs(await storeDir(), startedWith);
      },
      model: () => getState().p.settings.assistantModel,
      planTitle: (id) => {
        const { stories } = getState().p;
        return Object.hasOwn(stories, id) ? (stories[id].title ?? "Untitled") : null;
      },
      claudeCodeVersion,
      log,
      ...options,
    });
    await assistant.open();
    return assistant;
  })();
  return shared;
}

/**
 * After the user changes the assistant's instructions (Settings): stop its
 * Claude when it's idle and started with other ones, so the next message
 * resumes the conversation with the new text. Mid-turn, it's left alone and
 * the text counts from its next start.
 */
export async function assistantInstructionsChanged(): Promise<void> {
  if (!shared) return;
  const assistant = await shared;
  const now = getState().p.settings.assistantInstructions;
  if (assistant.conversation.status === "idle" && now !== startedWith) await assistant.stop();
}

/**
 * The user chose the assistant's model (in the bar): kept in Koda's settings,
 * so it holds across Start fresh and restarts (`--model` at each start), and
 * a running Claude switches now. "" leaves it to Claude Code.
 */
export async function chooseModel(value: string): Promise<void> {
  const model = value === "default" ? "" : value;
  setPersisted((p) => ({ ...p, settings: { ...p.settings, assistantModel: model } }));
  await (await appAssistant()).setModel(model);
}

/** A file or folder the user attaches, as Rust sees it. */
export interface FileInfo {
  path: string;
  dir: boolean;
  size: number;
}

/** What the bar reads natively to attach files (src-tauri: lib.rs `clipboard_files`, assistant.rs). */
export const nativeFiles = {
  /** The files copied in Finder, as paths (a page sees only their names). */
  clipboard: () => invoke<string[]>("clipboard_files"),
  /** Each of `paths` that exists, folder or not, and its size. */
  info: (paths: string[]) => invoke<FileInfo[]>("assistant_files", { paths }),
  /** An image file's bytes (at most 50 MB). */
  bytes: (path: string) => invoke<ArrayBuffer>("assistant_file_bytes", { path }),
  /**
   * What a text file holds, to compare an edit with: null when there's no such
   * file, undefined when it can't be read as text or is over 2 MB.
   */
  async text(path: string): Promise<string | null | undefined> {
    try {
      const [info] = await nativeFiles.info([path]);
      if (!info) return null;
      if (info.dir || info.size > 2 * 1024 * 1024) return undefined;
      const text = new TextDecoder().decode(await nativeFiles.bytes(path));
      return text.includes("\0") ? undefined : text;
    } catch {
      return undefined;
    }
  },
};
