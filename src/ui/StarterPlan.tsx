import { useCallback, useEffect, useState } from "react";
import { addStarterPlan, declineStarterPlan, starterState, type StarterState } from "../lib/starterPlan";
import { openOutsideStory } from "../lib/stories";
import { toast, useStore } from "../lib/store";
import { WithCode } from "./common";
import { Row } from "./SettingRow";

const WHAT =
  "Koda is yours to change. This plan has a planner to take a change to, a guide to ask about each part of the code, and a small first change to try. No Claude starts until you open one.";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The plan for changing Koda: whether it's there, and adding it. */
function useStarterPlan() {
  const answer = useStore((s) => s.p.starterPlan);
  const [state, setState] = useState<StarterState | null>(null);
  const [busy, setBusy] = useState(false);
  const look = useCallback(async () => {
    try {
      setState(await starterState());
    } catch (e) {
      setState({ kind: "no-clone", why: `Koda couldn't tell where its code is: ${message(e)}` });
    }
  }, []);
  // Again when it's added, and on coming back to the window: after a `git pull`, say.
  useEffect(() => {
    void look();
    window.addEventListener("focus", look);
    return () => window.removeEventListener("focus", look);
  }, [look, answer]);
  const add = async () => {
    setBusy(true);
    try {
      await addStarterPlan();
    } catch (e) {
      toast(`Couldn't add the plan: ${message(e)}`, "error");
    }
    await look();
    setBusy(false);
  };
  return { answer, state, busy, add };
}

const open = (id: string) =>
  void openOutsideStory(id).catch((e: unknown) => toast(`Couldn't open the plan: ${message(e)}`, "error"));

/** On the setup screen, from its start: whether to add the plan. It needs none of the steps. Says why where it can't be added. */
export function StarterQuestion() {
  const { answer, state, busy, add } = useStarterPlan();
  if (!state) return null;
  return (
    <>
      <div className="setup-section">Optional</div>
      <div className="setup-box">
        <div className="setup-step">
          <div className="setup-body">
            <h3>Add a plan for changing Koda?</h3>
            {state.kind === "no-clone" ? (
              <div className="dim">
                <WithCode text={state.why} />
              </div>
            ) : state.kind === "added" ? (
              <>
                <div role="status">Added: it&rsquo;s the Koda tab at the top.</div>
                <div className="starter-actions">
                  <button onClick={() => open(state.id)}>Open it</button>
                </div>
              </>
            ) : answer === null ? (
              <div className="dim" role="status">
                Not added. You can add it later in Settings › Setup &amp; updates.
              </div>
            ) : (
              <>
                <div className="dim">{WHAT}</div>
                <div className="starter-actions">
                  <button disabled={busy} onClick={() => void add()}>
                    {busy ? "Adding…" : "Add the plan"}
                  </button>
                  <button disabled={busy} onClick={declineStarterPlan}>
                    No thanks
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </>
  );
}

/** In Settings › Setup & updates: add it at any time, or go to it. */
export function StarterRow() {
  const { state, busy, add } = useStarterPlan();
  const plansOn = useStore((s) => s.p.settings.plansTab);
  const off = !plansOn && "Plans is off: turn it on in General first.";
  const why = off || (state?.kind === "no-clone" && state.why);
  return (
    <Row
      title="A plan for changing Koda"
      help={
        <>
          {WHAT}
          {why && (
            <div>
              <WithCode text={why} />
            </div>
          )}
        </>
      }
    >
      {state?.kind === "added" ? (
        <button disabled={!plansOn} onClick={() => open(state.id)}>
          Open
        </button>
      ) : (
        <button disabled={busy || !plansOn || state?.kind !== "ready"} onClick={() => void add()}>
          {busy ? "Adding…" : "Add the plan"}
        </button>
      )}
    </Row>
  );
}
