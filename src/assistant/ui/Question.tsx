/**
 * Claude's questions as a card: one at a time while asking, with its options
 * to pick; then what was asked and answered, which stays in the thread. The
 * keys and typed answers come through the bar's input (AssistantBar.tsx).
 */
import type { QuestionItem } from "../model";
import type { QuestionDraft } from "./questions";

export interface QuestionActions {
  /** Answer the current question with this option. */
  onPick: (option: number) => void;
  onToggle: (option: number) => void;
  /** Answer with what's ticked. */
  onConfirm: () => void;
  /** Go back to a question already answered. */
  onReopen: (question: number) => void;
  onSkip: () => void;
}

/** A question and its answer, in one that's been answered, skipped or ended. */
function Asked({ item }: { item: QuestionItem }) {
  return (
    <div className="asst-asked">
      {item.questions.map((q, i) => (
        <div key={i}>
          <div className="asst-asked-q">{q.text}</div>
          <div className={`asst-asked-a${item.state === "answered" ? "" : " none"}`}>
            {item.state === "answered" ? q.answer : item.state === "skipped" ? "Skipped" : "Not answered"}
          </div>
        </div>
      ))}
    </div>
  );
}

export function QuestionCard({
  item,
  draft,
  actions,
}: {
  item: QuestionItem;
  /** The answer being made, when this is the card the keys answer. */
  draft: QuestionDraft | null;
  actions: QuestionActions;
}) {
  if (item.state !== "asking") return <Asked item={item} />;
  const at = draft?.at ?? 0;
  const q = item.questions[at];
  const many = item.questions.length > 1;
  return (
    <div className="asst-perm asst-question enter">
      <div className="asst-perm-inner">
        {draft?.answers.map(
          (a, i) =>
            a !== undefined && (
              <button
                key={i}
                className="asst-question-before"
                title="Answer it again"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => actions.onReopen(i)}
              >
                <span>{item.questions[i].header || item.questions[i].text}</span> {a}
              </button>
            ),
        )}
        <div className="asst-question-head">
          <span className="dot" />
          {q.header}
          {many && (
            <span className="count">
              {at + 1} of {item.questions.length}
            </span>
          )}
        </div>
        <div className="asst-question-text">{q.text}</div>
        <div role="listbox" aria-label={q.text} aria-multiselectable={q.multi}>
          {q.options.map((o, i) => {
            const ticked = !!draft?.ticked.includes(i);
            const on = draft?.cursor === i;
            return (
              <div
                key={i}
                role="option"
                aria-selected={q.multi ? ticked : on}
                className={`asst-option${on ? " sel" : ""}`}
                // The input keeps the focus: its keys answer too.
                onMouseDown={(e) => e.preventDefault()}
                onClick={(e) => {
                  if (!draft) return;
                  if (q.multi) actions.onToggle(i);
                  // A double click's second one would answer the next question.
                  else if (e.detail < 2) actions.onPick(i);
                }}
              >
                {q.multi ? <span className={`tick${ticked ? " on" : ""}`}>{ticked && "✓"}</span> : <kbd>{i + 1}</kbd>}
                <span className="what">
                  <span className="label">{o.label}</span>
                  {o.description && <span className="desc">{o.description}</span>}
                </span>
              </div>
            );
          })}
        </div>
        <div className="asst-perm-actions">
          {q.multi && (
            <button className="primary" disabled={!draft?.ticked.length} onClick={actions.onConfirm}>
              Answer <kbd>⏎</kbd>
            </button>
          )}
          <span className="asst-perm-why">
            {q.multi ? "Pick any, or type your own answer above" : "Pick one, or type your own answer above"}
          </span>
          <span className="grow" />
          <button disabled={!draft} onClick={actions.onSkip}>
            Skip
          </button>
        </div>
      </div>
    </div>
  );
}
