import { collectRules, kill, spawn } from "./native";
import type { ModelChoice } from "./types";

/**
 * What a limited run may use without asking. Read-only shell commands
 * (`git diff`, `grep`, `ls`…) aren't listed: Claude Code allows those itself
 * and checks their options. A rule such as `Bash(git grep:*)` skips that check,
 * and `git grep -O<command>` or `git diff --output=<file>` would get through.
 */
export const READ_ONLY_TOOLS = ["Read", "Grep", "Glob", "Bash(gh pr view:*)", "Bash(gh pr diff:*)"];

/**
 * The arguments that say what a run may do. Neither loads project or local
 * settings: the worktree is the PR's own code, and a settings file committed
 * in it (`.claude/settings.local.json` too) could add hooks that run on this
 * machine before Claude has read a line.
 */
export function accessArgs(fullAccess: boolean): string[] {
  // Like the user's own Claude: their settings, plugins and MCP servers, every tool, nothing refused.
  if (fullAccess) return ["--permission-mode", "bypassPermissions", "--setting-sources", "user"];
  return [
    "--permission-mode",
    "dontAsk",
    "--tools",
    "Read,Grep,Glob,Bash",
    "--allowedTools",
    ...READ_ONLY_TOOLS,
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--setting-sources",
    "",
  ];
}

/** Every CLAUDE.md and rules file from home down to the clone, then what Koda knows about the repo, for the system prompt. */
export async function rulesFor(clonePath: string, repo?: string) {
  const rules = await collectRules(clonePath, repo);
  return {
    text: rules.map((r) => `<rules file="${r.path}">\n${r.content.trim()}\n</rules>`).join("\n\n"),
    paths: rules.map((r) => r.path),
  };
}

export class Cancelled extends Error {
  constructor() {
    super("Cancelled");
  }
}

export interface ClaudeRun<T> {
  output: T;
  sessionId: string;
  costUsd: number;
  durationMs: number;
  turns: number;
}

const running = new Map<string, string>();

/** Stop the run started with this job id, if any. */
export async function cancelClaude(jobId: string) {
  const id = running.get(jobId);
  if (id) await kill(id);
}

/**
 * Run `claude -p` in `cwd` with a JSON schema for the answer, reporting each
 * tool call as progress. It can only read, unless given full access.
 */
export async function runClaude<T>(opts: {
  jobId: string;
  prompt: string;
  system: string;
  schema: object;
  choice: ModelChoice;
  cwd: string;
  fullAccess: boolean;
  onProgress: (step: number, activity: string) => void;
}): Promise<ClaudeRun<T>> {
  const args = [
    "-p",
    opts.prompt,
    "--model",
    opts.choice.model,
    "--effort",
    opts.choice.effort,
    "--output-format",
    "stream-json",
    "--verbose",
    "--json-schema",
    JSON.stringify(opts.schema),
    "--append-system-prompt",
    opts.system,
    ...accessArgs(opts.fullAccess),
  ];

  const id = `${opts.jobId}-${Date.now()}`;
  running.set(opts.jobId, id);
  let step = 0;
  let result: Record<string, any> | null = null; // eslint-disable-line @typescript-eslint/no-explicit-any
  const started = Date.now();
  try {
    const exit = await spawn(id, "claude", args, opts.cwd, (line) => {
      let msg: Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg.type === "assistant") {
        for (const block of msg.message?.content ?? []) {
          if (block.type === "tool_use") {
            step++;
            opts.onProgress(step, describeTool(block.name, block.input));
          }
        }
      } else if (msg.type === "result") {
        result = msg;
      }
    });
    if (exit.killed) throw new Cancelled();
    const r = result as Record<string, any> | null; // eslint-disable-line @typescript-eslint/no-explicit-any
    if (!r || r.is_error || !r.structured_output) {
      const reason =
        r?.result || r?.subtype || exit.stderr.trim().split("\n").slice(-3).join(" ") || `exit ${exit.code}`;
      throw new Error(`Claude did not finish: ${String(reason).slice(0, 400)}`);
    }
    return {
      output: r.structured_output as T,
      sessionId: r.session_id,
      costUsd: r.total_cost_usd ?? 0,
      durationMs: r.duration_ms ?? Date.now() - started,
      turns: r.num_turns ?? step,
    };
  } finally {
    if (running.get(opts.jobId) === id) running.delete(opts.jobId);
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function describeTool(name: string, input: any): string {
  const short = (p: string) => p?.split("/").slice(-2).join("/") ?? "";
  switch (name) {
    case "Read":
      return `Reading ${short(input?.file_path)}`;
    case "Grep":
      return `Searching for ${input?.pattern}`;
    case "Glob":
      return `Listing ${input?.pattern}`;
    case "Bash":
      return String(input?.command ?? "").slice(0, 60);
    default:
      return name;
  }
}

// Dev only: this module holds app-wide state (store, timers, running
// processes). Hot-swapping it would leave the UI on a fresh, empty copy
// while the old one keeps running, so reload the page instead.
if (import.meta.hot) import.meta.hot.accept(() => window.location.reload());
