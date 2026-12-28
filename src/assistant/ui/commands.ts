/**
 * The bar's commands, typed after a `/`: which there are, how the menu finds
 * them, and the model's name for the footer. Pure, so it's tested apart from
 * React. Nothing here knows stream-json: a command runs through `Assistant`.
 *
 * Only what makes sense in the bar is offered: Claude Code's commands about
 * the conversation (compact, context, usage), choosing the model, and Start
 * fresh as `/clear`. Its terminal ones (/color, /config, /init, /loop…) aren't,
 * and a message starting with any other `/word` goes to Claude as words.
 */
import type { ActionId } from "../../lib/actions";
import type { Conversation, ModelOption } from "../model";

export interface BarCommand {
  name: string;
  /** What may follow it, shown after the name. */
  hint?: string;
  description: string;
  /** Other names it's found by (`/cost`, Claude Code's old name for `/usage`). */
  also?: string[];
  /**
   * `claude`: Claude Code runs it (`Assistant.command`), only between turns;
   * `model`: the model list; `fresh`: Koda's Start fresh.
   */
  kind: "claude" | "model" | "fresh";
  /** The app's action that does the same, whose shortcut is shown. */
  action?: ActionId;
}

export const BAR_COMMANDS: BarCommand[] = [
  {
    name: "compact",
    hint: "[what to keep]",
    description: "Summarise the conversation so far, to free up context",
    kind: "claude",
  },
  { name: "context", description: "How full the context is, and with what", kind: "claude" },
  { name: "usage", description: "Your plan's usage and limits", also: ["cost"], kind: "claude" },
  { name: "model", hint: "[model]", description: "Choose the model, for this and later conversations", kind: "model" },
  {
    name: "clear",
    description: "Start fresh: a new conversation",
    also: ["fresh", "new"],
    kind: "fresh",
    action: "assistant-start-fresh",
  },
];

/** The draft as a command: `/name args`. Null when it isn't one. */
export function parseSlash(draft: string): { name: string; args: string; spaced: boolean } | null {
  const m = /^\/([^\s/]*)(\s+([\s\S]*))?$/.exec(draft);
  if (!m) return null;
  return { name: m[1].toLowerCase(), args: (m[3] ?? "").trim(), spaced: m[2] !== undefined };
}

/** Whether Claude Code has a command (when it's said which it has; Koda's own are always there). */
const offered = (c: BarCommand, available: readonly string[] | null) =>
  c.kind !== "claude" || !available || available.includes(c.name);

/** The command with this name (or another of its names), if the bar offers it. */
export function findCommand(name: string, available: readonly string[] | null): BarCommand | undefined {
  return BAR_COMMANDS.find((c) => (c.name === name || c.also?.includes(name)) && offered(c, available));
}

/** The commands whose names start with what's typed after the `/`. */
export function matchCommands(query: string, available: readonly string[] | null): BarCommand[] {
  const q = query.toLowerCase();
  return BAR_COMMANDS.filter(
    (c) => offered(c, available) && (c.name.startsWith(q) || c.also?.some((a) => a.startsWith(q))),
  );
}

/**
 * The models to list for what's typed after `/model `: Claude Code's usual
 * ones, and its older ones too once something is typed that matches them.
 */
export function matchModels(query: string, models: readonly ModelOption[]): ModelOption[] {
  const q = query.trim().toLowerCase();
  if (!q) return models.filter((m) => !m.more);
  return models.filter((m) => [m.value, m.name, m.model].some((s) => s.toLowerCase().includes(q)));
}

/** A model id as a name, when Claude Code hasn't named it: `claude-sonnet-5-5` → "Sonnet 5.5". */
export function prettyModel(id: string): string {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(id);
  if (!m) return id;
  return `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ""}`;
}

/** A model's name: from Claude Code's list (by what `--model` takes, or the model it stands for), or its id's. */
export function modelName(valueOrId: string, models: readonly ModelOption[]): string {
  const byValue = models.find((m) => m.value === valueOrId && m.value !== "default");
  if (byValue) return byValue.name;
  const byModel = models.find((m) => m.model === valueOrId && m.value !== "default");
  return byModel?.name ?? prettyModel(valueOrId);
}

/**
 * The model the footer names: the one Claude runs now, while it runs; else the
 * one the next start uses (the user's choice, or Claude Code's default).
 */
export function currentModel(c: Conversation, chosen: string): { name: string; isDefault: boolean } {
  const models = c.claude.models;
  if (c.status !== "off" && c.model) return { name: modelName(c.model, models), isDefault: !chosen };
  if (chosen) return { name: modelName(chosen, models), isDefault: false };
  const fallback = models.find((m) => m.value === "default");
  return { name: fallback?.model ? modelName(fallback.model, models) : "Default", isDefault: true };
}

/** Whether `option` is what's chosen now ("" is Claude Code's default). */
export const isChosen = (option: ModelOption, chosen: string) =>
  chosen ? option.value === chosen : option.value === "default";
