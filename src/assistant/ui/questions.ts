/**
 * Answering a question's card, before it's sent: which of its questions is
 * asked now, the option the keys are on, what's ticked and what's answered so
 * far. Pure, so it's tested apart from React; AssistantBar.tsx keeps it, since
 * the input's keys and words answer too, and Question.tsx draws it.
 */
import type { QuestionItem } from "../model";

export interface QuestionDraft {
  /** The question item's id. */
  id: string;
  /** Which of its questions is asked now. */
  at: number;
  /** The option the keys are on. */
  cursor: number;
  /** The options ticked, when several may be. */
  ticked: number[];
  /** The answers so far, by question. */
  answers: (string | undefined)[];
}

export const startDraft = (item: QuestionItem): QuestionDraft => ({
  id: item.id,
  at: 0,
  cursor: 0,
  ticked: [],
  answers: item.questions.map(() => undefined),
});

const go = (d: QuestionDraft, at: number): QuestionDraft => ({ ...d, at, cursor: 0, ticked: [] });

/** Back to a question already answered, to answer it again. */
export const reopen = (d: QuestionDraft, at: number): QuestionDraft =>
  d.answers[at] === undefined ? d : go({ ...d, answers: d.answers.map((a, i) => (i === at ? undefined : a)) }, at);

/** Tick an option, or take its tick off. */
export const toggle = (d: QuestionDraft, option: number): QuestionDraft => ({
  ...d,
  cursor: option,
  ticked: d.ticked.includes(option) ? d.ticked.filter((o) => o !== option) : [...d.ticked, option],
});

type Key = Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">;

/**
 * What a key does to the card while the input is empty, or null when it's not
 * the card's: ↑↓ and an option's number move to it (with several to pick, the
 * number ticks it, and so does Space), ← goes back a question. ⏎ is the bar's.
 */
export function questionKey(d: QuestionDraft, item: QuestionItem, e: Key): QuestionDraft | null {
  if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return null;
  const { options, multi } = item.questions[d.at];
  const n = options.length;
  if (e.key === "ArrowLeft" && d.at > 0) return reopen(d, d.at - 1);
  if (!n) return null;
  if (e.key === "ArrowDown") return { ...d, cursor: (d.cursor + 1) % n };
  if (e.key === "ArrowUp") return { ...d, cursor: (d.cursor + n - 1) % n };
  if (e.key === " " && multi) return toggle(d, d.cursor);
  const option = /^[1-9]$/.test(e.key) ? Number(e.key) - 1 : -1;
  if (option < 0 || option >= n) return null;
  return multi ? toggle(d, option) : { ...d, cursor: option };
}

/**
 * What the current question's answer is: the words typed, the ticked options
 * (both, when there are both), or the option the keys are on. Null when
 * there's none.
 */
export function answerNow(d: QuestionDraft, item: QuestionItem, typed = ""): string | null {
  const { options } = item.questions[d.at];
  const words = typed.trim();
  // In the options' order, not the order they were ticked in.
  const picked = options.filter((_, i) => d.ticked.includes(i)).map((o) => o.label);
  if (picked.length || words) return [...picked, ...(words ? [words] : [])].join(", ");
  return options[d.cursor]?.label ?? null;
}

/** The current question is answered: on to the next open one, or `done` with every answer. */
export function answerWith(d: QuestionDraft, answer: string): { draft: QuestionDraft; done: string[] | null } {
  const answers = d.answers.map((a, i) => (i === d.at ? answer : a));
  const next = answers.findIndex((a) => a === undefined);
  if (next < 0) return { draft: { ...d, answers }, done: answers as string[] };
  return { draft: go({ ...d, answers }, next), done: null };
}
