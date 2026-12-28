/**
 * Who the assistant is and what it may do without asking, as the arguments
 * its `claude` starts with: Koda's role prompt and the user's instructions,
 * its permission mode, the few commands that always ask, the tools it doesn't
 * have, and where its memory lives.
 *
 * It runs in Claude Code's auto mode, the user's choice: what it does runs
 * without a prompt, writes included, and only `ASK_RULES` come to the bar.
 */
import ROLE_TEXT from "../../plan-files/roles/assistant.md?raw";

/** Koda's role prompt for its assistant, added to its system prompt at every start and resume. */
export const ASSISTANT_ROLE = ROLE_TEXT.trim();

/**
 * Claude Code's permission mode: `auto` runs commands and edits without
 * asking, and its own check refuses what looks dangerous (the call then shows
 * as denied). `ask` rules still ask in it (checked in 2.1.354).
 */
export const PERMISSION_MODE = "auto";

/** Koda's commands that only read. `--plan <id>` goes after them, so the rule's prefix matches. */
const KODA_READS = ["list", "show", "changes", "read", "search", "help", "repo show", "repo list", "repo path"];

/** gh commands that only read. */
const GH_READS = [
  "pr view",
  "pr list",
  "pr diff",
  "pr checks",
  "pr status",
  "issue view",
  "issue list",
  "search prs",
  "search issues",
  "repo view",
  "run list",
  "run view",
];

/**
 * Claude Code permission rules for what auto mode needn't even check: reading
 * files anywhere, Koda's and gh's reads, messages to planners, and the app's
 * own actions. `cmd *` also
 * matches `cmd` alone, and not `cmdx`; a command chained after one of these
 * is checked on its own. A wildcard in the middle (`koda --plan * show *`)
 * would also match `koda --plan x subtask update y --now "a show b"`, so the
 * role prompt puts `--plan` after the command instead.
 */
export const ALLOWED_TOOLS = [
  "Read",
  "Grep",
  "Glob",
  ...KODA_READS.map((c) => `Bash(koda ${c} *)`),
  "Bash(koda log --since *)",
  "Bash(koda send plan *)",
  // The app's own actions: reversible, and the user sees them happen. The few that aren't are refused by the app.
  "Bash(koda app *)",
  ...GH_READS.map((c) => `Bash(gh ${c} *)`),
];

/** The ways to write a forced push: the flag, first or later, and a `+` before what's pushed. */
const FORCED = ["--force*", "* --force*", "-f*", "* -f*", "* +*"];

/**
 * What always asks, auto mode or not, and even after an "Always allow":
 * Claude Code checks `ask` rules before anything else. Only what's rare and
 * can't be undone, so the bar seldom interrupts: merges (through `gh api`
 * too), deleting or archiving a repo, changing who can see one, forced pushes,
 * hard resets, and removing things from a plan. Ask, not deny, so the user can say yes each time.
 *
 * Sending the user's words as their approval asks too, for another reason:
 * that prompt is Koda's own (approvals.ts), and only its Allow lets it through.
 */
export const ASK_RULES = [
  "Bash(gh pr merge *)",
  "Bash(gh api */merge*)",
  "Bash(gh api *mergePullRequest*)",
  "Bash(gh repo delete *)",
  "Bash(gh repo archive *)",
  "Bash(gh repo edit *--visibility*)",
  "Bash(gh api *visibility=*)",
  "Bash(gh api *private=*)",
  ...["git", "git -C *"].flatMap((git) => [
    ...FORCED.map((f) => `Bash(${git} push ${f})`),
    `Bash(${git} reset --hard*)`,
  ]),
  ...["subtask", "pr", "step", "area"].flatMap((c) => [
    `Bash(koda ${c} remove *)`,
    `Bash(koda --plan * ${c} remove *)`,
  ]),
  "Bash(koda approval send *)",
  "Bash(koda --plan * approval send*)",
];

/** Tools the bar can't show: the assistant doesn't plan. */
export const DISALLOWED_TOOLS = ["EnterPlanMode", "ExitPlanMode"];

/** The assistant's Claude Code memory: in its own folder, so Start fresh keeps it. */
export const memoryDir = (dataDir: string) => `${dataDir.replace(/\/+$/, "")}/assistant/memory`;

/**
 * What's added to the assistant's system prompt: Koda's role prompt, then the
 * user's own instructions (Settings › Instructions), if any.
 */
export function assistantSystemPrompt(instructions = ""): string {
  return [ASSISTANT_ROLE, instructions.trim()].filter(Boolean).join("\n\n");
}

/**
 * The arguments the assistant's `claude` gets at every start and resume, for
 * Koda's data folder `dataDir` and the user's instructions for it.
 */
export function assistantArgs(dataDir: string, instructions = ""): string[] {
  return [
    "--append-system-prompt",
    assistantSystemPrompt(instructions),
    "--permission-mode",
    PERMISSION_MODE,
    "--allowedTools",
    ...ALLOWED_TOOLS,
    "--disallowedTools",
    ...DISALLOWED_TOOLS,
    "--settings",
    JSON.stringify({ autoMemoryDirectory: memoryDir(dataDir), permissions: { ask: ASK_RULES } }),
    // The plans' files are among its folders too.
    "--add-dir",
    dataDir,
  ];
}
