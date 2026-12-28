import { Fragment } from "react";
import { ROLE_NAMES, whatKodaGives, type GivenPart, type GivenRole } from "../lib/givenContext";
import { useStore } from "../lib/store";
import { openTab } from "../lib/views";

const FROM_LABEL: Record<GivenPart["from"], string> = {
  koda: "Koda's",
  yours: "Yours",
  generated: "Filled in at launch",
};

/** Koda's text with each ‹placeholder› marked. */
function Marked({ text }: { text: string }) {
  return (
    <>
      {text.split(/(‹[^›]*›)/).map((piece, i) =>
        piece.startsWith("‹") ? (
          <mark key={i} className="given-placeholder">
            {piece}
          </mark>
        ) : (
          <Fragment key={i}>{piece}</Fragment>
        ),
      )}
    </>
  );
}

/**
 * Read-only: everything Koda gives one of its Claudes, in the order it gets
 * them. Koda's own texts in full, the user's instructions where they land,
 * and placeholders for what's made at launch.
 */
export function GivenContext({ role }: { role: GivenRole }) {
  const settings = useStore((s) => s.p.settings);
  const parts = whatKodaGives(role, settings);
  return (
    <div className="page given">
      <h1>What Koda gives {ROLE_NAMES[role]}</h1>
      <p className="given-intro">
        Read-only, in the order it gets them. Koda's own texts are shown in full;{" "}
        <mark className="given-placeholder">‹…›</mark> marks what's filled in at launch. Your instructions are shown
        where they land: change them in{" "}
        <button className="link" onClick={() => openTab({ kind: "settings" })}>
          Settings › Instructions
        </button>
        .
      </p>
      {parts.map((p, i) => (
        <section key={i} className={`given-part from-${p.from}`}>
          <h2>
            <span className="given-step">{i + 1}</span>
            {p.title}
            <span className="chip muted">{FROM_LABEL[p.from]}</span>
          </h2>
          <p className="given-how">{p.how}</p>
          {p.from === "yours" && !p.text ? (
            <p className="given-empty">Empty: nothing is added.</p>
          ) : (
            <pre className="given-text">
              <Marked text={p.text} />
            </pre>
          )}
        </section>
      ))}
    </div>
  );
}
