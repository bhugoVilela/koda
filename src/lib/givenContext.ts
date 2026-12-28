import { ALLOWED_TOOLS, ASK_RULES, ASSISTANT_ROLE, DISALLOWED_TOOLS, PERMISSION_MODE } from "../assistant/role";
import { compactionText } from "./compaction";
import { REVIEW_SCHEMA, reviewSystemParts } from "./reviewer";
import { PLAN_POINTER, ROLE_PROMPTS, userInstructions } from "./stories";
import { FULL_ACCESS_KEY, type Settings } from "./types";

/** The Claudes whose context Settings › Instructions shows: a plan's planner, a subtask's task Claude, the assistant, a review. */
export type GivenRole = "planner" | "task" | "assistant" | "reviewer";

/** One thing a Claude receives, in the order it gets them. */
export interface GivenPart {
  title: string;
  /** How and when it arrives. */
  how: string;
  /**
   * koda: Koda's own text, in full (‹…› marks what's filled in at launch).
   * yours: what you wrote in Settings, as it lands ("" when the field is empty).
   * generated: made at launch; `text` describes it.
   */
  from: "koda" | "yours" | "generated";
  text: string;
}

export const ROLE_NAMES: Record<GivenRole, string> = {
  planner: "a plan's Claude (the planner)",
  task: "a task Claude",
  assistant: "the assistant",
  reviewer: "a review",
};

const CLAUDE_CODE: GivenPart = {
  title: "Claude Code's own system prompt",
  how: "Claude Code's built-in instructions and tools. Koda doesn't change them.",
  from: "generated",
  text: "‹Claude Code's built-in system prompt, plus your own ~/.claude settings, CLAUDE.md and plugins›",
};

const KNOWLEDGE: GivenPart = {
  title: "The repos' knowledge",
  how: "Loaded at every start and resume: the CLAUDE.md Koda keeps for each of the plan's repos.",
  from: "generated",
  text: "‹For each repo the plan works on: how to build and check it, its conventions and its gotchas, as kept with `koda repo write`›",
};

const briefing = (task: boolean): GivenPart => ({
  title: "The Koda briefing",
  how: "From Koda's start-up hook (`koda prime`), at every start and resume. Up to 10K characters; it points to the rest.",
  from: "generated",
  text: task
    ? "‹The subtask's title, ticket, series step, status and summary; its own memory (subtasks/<subtask>/memory.md); the plan's memory.md; Since you last looked: what's open for it, then what others changed on its subtask and the plan›"
    : "‹The plan's memory.md; a reminder when a memory tidy is due; Since you last looked: what's open for it, then what others changed›",
});

/** Koda's role prompt for a planner or task Claude. */
const rolePrompt = (r: "planner" | "task"): GivenPart => ({
  title: r === "task" ? "Koda's role prompt for a task Claude" : "Koda's role prompt for the planner",
  how: "Added to the end of its system prompt (--append-system-prompt) at every start and resume, before your instructions. Claude Code's system prompt snapshot is off for it, so a resumed conversation gets the text of the Koda it runs in. Koda's reference is in `koda help <topic>`, which it reads when it needs it.",
  from: "koda",
  text: ROLE_PROMPTS[r],
});

/** The per-turn line from Koda's UserPromptSubmit hook. */
const turn = (task: boolean): GivenPart => ({
  title: "Each turn: what others changed",
  how: "From Koda's hook on each of your messages (`koda prime --turn`), only when something changed since its last turn. Up to 320 characters.",
  from: "generated",
  text: task
    ? "‹Koda: since your last turn, … : what the user, the planner, GitHub or Koda changed on its subtask (`koda changes` for more)›"
    : "‹Koda: since your last turn, … : what the user, task Claudes, GitHub or Koda changed in the plan (`koda changes` for more)›",
});

/** The line on saving to memory from Koda's PostToolUse hook. */
const nudge: GivenPart = {
  title: "After a tool call: save to memory",
  how: "From Koda's hook on its tool calls (`koda prime --tool`), one line after 80K tokens without a memory write, then not again for another 80K. A write or a compaction starts the count again.",
  from: "generated",
  text: "‹Koda: it's been a while since you wrote to memory. If something here is worth keeping and isn't written down yet, write it now›",
};

/** What a compaction's summary should keep, from Koda's PreCompact hook. */
const compaction = (role: "planner" | "task", settings: Settings): GivenPart => {
  const key = role === "task" ? "taskCompaction" : "plannerCompaction";
  return {
    title: "When its conversation is compacted",
    how: "From Koda's hook before every compaction (`koda prime --compact`): added to what Claude Code asks for in its summary. What you type after /compact wins over it. Change it in Settings › Instructions; empty adds nothing.",
    from: settings[key] === null ? "koda" : "yours",
    text: compactionText(key, settings),
  };
};

/** The user's instructions for a planner or task Claude, as they land in its system prompt. */
const yours = (role: "planner" | "task", settings: Settings): GivenPart => ({
  title: role === "task" ? "Your Task Claude instructions" : "Your Planner instructions",
  how: "Added to its system prompt (--append-system-prompt) after Koda's role prompt, at every start and resume. Claude Code's system prompt snapshot is off for it, so a resumed conversation gets your text as it is now. Empty adds nothing.",
  from: "yours",
  text: userInstructions(role, settings) ?? "",
});

/**
 * Everything Koda gives `role`, in order, for Settings' read-only "See what
 * Koda gives it" tab. Koda's fixed texts come from the same places it sends
 * them from, so this can't drift from what Claude gets.
 */
export function whatKodaGives(role: GivenRole, settings: Settings): GivenPart[] {
  if (role === "planner")
    return [
      CLAUDE_CODE,
      rolePrompt("planner"),
      yours("planner", settings),
      {
        title: "The plan folder's CLAUDE.md",
        how: "Loaded at every start and resume, since it runs in the plan's folder: a pointer for any Claude started there.",
        from: "koda",
        text: PLAN_POINTER,
      },
      KNOWLEDGE,
      briefing(false),
      {
        title: "The plan's overview",
        how: "From a second start-up hook (`koda prime --hook --overview`), at every start, resume and compaction: what `koda show` prints. A hook of its own, so it has its own 10K characters beside the briefing. A planner gets no first message from Koda: it waits for yours.",
        from: "generated",
        text: "‹The plan's title, ticket and repos; open subtasks by area with their status, what they need and their now line; done subtasks' titles by area; what's in motion: running Claudes, open PRs›",
      },
      turn(false),
      nudge,
      compaction("planner", settings),
    ];
  if (role === "task")
    return [
      CLAUDE_CODE,
      rolePrompt("task"),
      yours("task", settings),
      KNOWLEDGE,
      briefing(true),
      {
        title: "This subtask's work",
        how: "From a second start-up hook (`koda prime --hook --overview`), at every start, resume and compaction, with the checkouts' state read fresh each time. A hook of its own, so it has its own 10K characters beside the briefing; a spec over 8K is cut with a pointer to `koda show <subtask> --spec`. A task Claude gets no first message from Koda: it waits for yours. Started with something to do (`koda send`, Address comments), that request alone is its first message.",
        from: "generated",
        text: "‹Its spec (subtasks/<subtask>/spec.md); its own folder, <Koda's data>/tasks/<plan>/<subtask>; each of its repos' checkouts with its path, branch and uncommitted files, or \"no local clone found\"›",
      },
      turn(true),
      nudge,
      compaction("task", settings),
    ];
  if (role === "assistant")
    return [
      CLAUDE_CODE,
      {
        title: "Koda's role prompt for the assistant",
        how: "Added to the end of its system prompt (--append-system-prompt) at every start and resume, before your instructions. Claude Code's system prompt snapshot is off for it, so a resumed conversation gets the text of the Koda it runs in.",
        from: "koda",
        text: ASSISTANT_ROLE,
      },
      {
        title: "Your Assistant instructions",
        how: "Added to its system prompt (--append-system-prompt) after Koda's role prompt. Changing them restarts an idle assistant, so its next message resumes the conversation with them. Empty adds nothing.",
        from: "yours",
        text: settings.assistantInstructions.trim(),
      },
      {
        title: "What it may do without asking",
        how: "It runs in Claude Code's auto mode (--permission-mode), given at every start: commands and file edits run without asking you, and Claude Code's own check refuses what looks dangerous. Only the few things below that can't be undone ask in the bar, every time (`ask` rules in --settings), and so does sending a planner your approval.",
        from: "koda",
        text: [
          `Permission mode: ${PERMISSION_MODE}`,
          "",
          "Always asks:",
          ...ASK_RULES.map((r) => `  ${r}`),
          "",
          "Runs without Claude Code's check:",
          ...ALLOWED_TOOLS.map((r) => `  ${r}`),
          "",
          "Not available (the bar can't show them):",
          ...DISALLOWED_TOOLS.map((r) => `  ${r}`),
        ].join("\n"),
      },
      {
        title: "Its memory",
        how: "Claude Code's own memory, kept in Koda's assistant folder (autoMemoryDirectory), so Start fresh keeps it. Its index is loaded at every start.",
        from: "generated",
        text: "‹<Koda's data>/assistant/memory/MEMORY.md and the notes it points to, which the assistant writes›",
      },
    ];
  const RULES = '‹The repo\'s own rules: its CLAUDE.md and rules files, each in <rules file="…">›';
  const parts = reviewSystemParts(settings.extraInstructions, settings.commentInstructions, RULES, false);
  const access = (full: boolean) => reviewSystemParts("", "", "", full).find((p) => p.from === "access")!.text;
  const kinds = (["quick", "deep"] as const).map((mode) => ({ mode, full: settings[FULL_ACCESS_KEY[mode]] }));
  const part = (from: string) => parts.find((p) => p.from === from)?.text ?? "";
  const system = "Part of its system prompt (--append-system-prompt), for quick and deep reviews and follow-ups.";
  return [
    {
      ...CLAUDE_CODE,
      text: "‹Claude Code's built-in system prompt. A review that only reads gets Read, Grep, Glob and read-only Bash, no MCP servers or slash commands, and none of your settings. One with full access gets every tool, and your own ~/.claude settings, plugins and MCP servers. Neither loads the PR's own settings›",
    },
    { title: "Koda's review instructions", how: system, from: "koda", text: part("koda") },
    {
      title: "What it may do",
      how: `${system} Set for each kind in Settings › Instructions › Reviewer.`,
      from: "koda",
      text: kinds
        .map(({ mode, full }) => `${mode === "quick" ? "Quick" : "Deep"} reviews:\n${access(full)}`)
        .join("\n\n"),
    },
    {
      title: "Your Reviewer instructions",
      how: `${system} Empty adds nothing.`,
      from: "yours",
      text: part("reviewer"),
    },
    {
      title: "Your Comment instructions",
      how: `${system} Empty adds nothing.`,
      from: "yours",
      text: part("comments"),
    },
    { title: "The repo's rules", how: system, from: "generated", text: part("rules") },
    {
      title: "The review prompt",
      how: "Its message: the PR to review.",
      from: "generated",
      text: "‹The PR (repo, number, title, author), its head commit and base branch and how to diff them, its description and the discussion so far. A follow-up also gets the author's changes since the last round and the findings still open. If you've commented on the PR, it also gets your comments and colleagues' ones outside the diff, to say what became of each (the answer's shape then has a list for it)›",
    },
    {
      title: "The answer's shape",
      how: "The JSON schema its answer must follow (--json-schema).",
      from: "koda",
      text: JSON.stringify(REVIEW_SCHEMA, null, 2),
    },
  ];
}
