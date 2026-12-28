import { run, storeDir, storeRead } from "./native";
import type { ModelChoice } from "./types";

/**
 * One finding's outcome when a review was posted, as `post()` logs it.
 * Lines written before skips were tracked have no `outcome`: they were posted.
 */
export interface FeedbackEntry {
  at: string;
  outcome?: "posted" | "skipped";
  pr: string;
  round: number;
  model: string;
  findingId: string;
  severity: string;
  file: string | null;
  line: number | null;
  suggested: string;
  submitted: string | null;
  event: "COMMENT" | "APPROVE";
}

export const FEEDBACK_FILE = "comment-feedback.jsonl";

export async function readFeedback(): Promise<FeedbackEntry[]> {
  const raw = (await storeRead(FEEDBACK_FILE)) ?? "";
  const out: FeedbackEntry[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      /* skip a damaged line */
    }
  }
  return out;
}

type Posted = FeedbackEntry & { submitted: string };
const isPosted = (e: FeedbackEntry): e is Posted => e.outcome !== "skipped" && typeof e.submitted === "string";

/**
 * Posted comments after the last accepted improvement. Skipped findings are
 * tracked in the same log but not used here yet.
 */
export const pendingFeedback = (entries: FeedbackEntry[], reviewedAt: string | null): Posted[] =>
  entries.filter(isPosted).filter((e) => !reviewedAt || e.at > reviewedAt);

export interface Proposal {
  instructions: string;
  changes: string[];
  /** The latest entry this proposal was based on. */
  through: string;
}

const SCHEMA = {
  type: "object",
  required: ["instructions", "changes"],
  properties: {
    instructions: {
      type: "string",
      description: "The full, rewritten comment instructions: a short markdown list.",
    },
    changes: {
      type: "array",
      items: { type: "string" },
      description: "What changed and why, one line each, citing the pattern in the feedback.",
    },
  },
};

const MAX_ENTRIES = 200;

/**
 * Ask Claude to rewrite the comment instructions from what the reviewer did
 * to its suggested comments: kept, edited, or rewritten.
 */
export async function proposeCommentInstructions(
  pending: Posted[],
  current: string,
  choice: ModelChoice,
): Promise<Proposal> {
  const sample = pending.slice(-MAX_ENTRIES).map((e) => ({
    severity: e.severity,
    suggested: e.suggested,
    submitted: e.submitted,
    unchanged: e.suggested.trim() === e.submitted.trim(),
  }));
  const prompt = `A code reviewer uses an assistant that drafts pull request review comments. Before posting, the reviewer edits each draft. Below are drafts ("suggested") next to what the reviewer actually posted ("submitted").

Your job: update the instructions the assistant follows when writing comments, so future drafts need fewer edits.

- Look for consistent patterns: tone, length, structure, phrasing, how suggestions are offered, what gets cut or added, how nits are marked.
- Drafts posted unchanged show what already works: keep those behaviours.
- Only add a rule when the feedback shows it more than once, or the edit is unambiguous. Don't invent preferences.
- Keep rules about how comments are written, not about what to look for in code.
- Keep the instructions short: a markdown list of at most 15 concrete rules. Merge or drop old rules that the feedback contradicts.

Current instructions:
<current>
${current.trim() || "(none yet)"}
</current>

Feedback (${sample.length} comments):
${JSON.stringify(sample, null, 1)}`;

  const out = await run(
    "claude",
    [
      "-p",
      prompt,
      "--model",
      choice.model,
      "--effort",
      choice.effort,
      "--output-format",
      "json",
      "--json-schema",
      JSON.stringify(SCHEMA),
      "--tools",
      "",
      "--strict-mcp-config",
      "--disable-slash-commands",
      "--setting-sources",
      "local",
      "--no-session-persistence",
    ],
    { cwd: await storeDir() },
  );
  let result: Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  try {
    result = JSON.parse(out.stdout);
  } catch {
    throw new Error(`Claude failed: ${(out.stderr || out.stdout).trim().slice(0, 300)}`);
  }
  const structured = result.structured_output;
  if (result.is_error || !structured?.instructions) {
    throw new Error(`Claude did not return instructions: ${String(result.result ?? result.subtype).slice(0, 300)}`);
  }
  return {
    instructions: structured.instructions.trim(),
    changes: structured.changes ?? [],
    through: pending.at(-1)?.at ?? new Date().toISOString(),
  };
}
