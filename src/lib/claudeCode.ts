/** The user's Claude Code: its version, the one Koda needs, and what to say when it's too old or missing. */
import { reloadEnv, run } from "./native";
import { getState, setRuntime } from "./store";

/**
 * The versions of Claude Code Koda stands on.
 *
 * `min`: the oldest Koda's launches were confirmed on (`--system-prompt-snapshot off`, how much context a
 * hook may give). Raise it when Koda starts passing or reading something newer; every flag it passes now
 * came in 2.1.267 or before.
 *
 * `tested`: the newest the assistant's round trips passed on. Raise it after `npm run assistant:live` or
 * `assistant:record` passes on a newer one (src/assistant/README.md). A newer Claude Code gets no warning:
 * this is only named when its output can't be read.
 */
export const CLAUDE_CODE = { min: "2.1.346", tested: "2.1.354" } as const;

/** `claude --version`'s answer: its version line, no `claude` on the PATH, or one that doesn't run. */
export type ClaudeCode =
  { state: "found"; line: string } | { state: "missing"; error: string } | { state: "failed"; error: string };

/** The version in a line like `2.1.353 (Claude Code)`, or null. */
export const versionIn = (line: string): string | null => /\d+\.\d+\.\d+/.exec(line)?.[0] ?? null;

/** Whether a version line like `2.1.353 (Claude Code)` is older than `min`; false if it has no version. */
export function olderThan(line: string, min: string): boolean {
  const have = versionIn(line)?.split(".").map(Number);
  if (!have) return false;
  const need = min.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (have[i] !== need[i]) return have[i] < need[i];
  return false;
}

/** Asks the `claude` Koda launches (the first on the login shell's PATH) for its version. */
export async function readClaudeCode(): Promise<ClaudeCode> {
  try {
    const out = await run("claude", ["--version"]);
    const first = (s: string) => s.trim().split("\n")[0] ?? "";
    if (out.code !== 0) return { state: "failed", error: first(out.stderr || out.stdout) || `exit ${out.code}` };
    return { state: "found", line: first(out.stdout) };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    // Rust's `command` (proc.rs), when no folder on the PATH has it.
    return { state: error.includes("was not found on the login shell's PATH") ? "missing" : "failed", error };
  }
}

/** Reads it again for the notice, Settings and the assistant. One that was missing may be on a PATH set since. */
export async function refreshClaudeCode(): Promise<ClaudeCode> {
  if (getState().r.claudeCode?.state === "missing") await reloadEnv().catch(() => undefined);
  const claudeCode = await readClaudeCode();
  setRuntime((r) => ({ ...r, claudeCode }));
  return claudeCode;
}

/** The version running, as last read, or null when it isn't known. */
export function claudeCodeVersion(): string | null {
  const c = getState().r.claudeCode;
  return c?.state === "found" ? versionIn(c.line) : null;
}

/** What the notice under the title bar says, or null when there's nothing to say. `code` is in backticks. */
export function claudeNotice(c: ClaudeCode | null): { title: string; text: string } | null {
  if (c?.state === "missing")
    return {
      title: "Claude Code isn't installed",
      text: "Koda couldn't find `claude` on your login shell's PATH. Reviews, plan and task Claudes and the assistant all run on it. Install it from https://claude.com/claude-code, then check again.",
    };
  if (c?.state === "found" && olderThan(c.line, CLAUDE_CODE.min))
    return {
      title: `Claude Code ${versionIn(c.line)} is too old for some of Koda`,
      text: `Plan and task Claudes and the assistant need ${CLAUDE_CODE.min} or newer: on an older one they may not start, or miss their instructions. Run \`claude update\` in a terminal, then check again.`,
    };
  return null;
}
