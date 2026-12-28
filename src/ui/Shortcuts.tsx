import { Fragment, useEffect, useRef, useState } from "react";
import type { Action } from "../lib/actions";
import { bindingOf, inMenu, recordKeys } from "../lib/runActions";
import {
  BINDABLE,
  holderOf,
  isChanged,
  refusal,
  withDefaults,
  withLeaveToTerminals,
  withShortcutFor,
} from "../lib/shortcutChoices";
import { shortcutFrom, shortcutLabel } from "../lib/shortcuts";
import { toast, useStore } from "../lib/store";
import type { ShortcutChoices } from "../lib/types";
import { Block, useFound, useSearching } from "./SettingRow";

const MODIFIER_KEYS = ["Meta", "Control", "Alt", "Shift", "CapsLock", "Fn"];
const titleOf = (a: Action) => a.title.replace(/…$/, "");

/** The table's headings, each from this action on, in the order of ACTIONS. */
const GROUPS: readonly [from: string, title: string][] = [
  ["open-settings", "Opening"],
  ["show-board", "Showing"],
  ["toggle-assistant", "Assistant"],
  ["jump-back", "Going back and forward"],
  ["close-window", "Window and help"],
];
const GROUP_OF = new Map<string, string>();
for (const a of BINDABLE) {
  const starts = GROUPS.find(([from]) => from === a.id)?.[1];
  GROUP_OF.set(a.id, starts ?? [...GROUP_OF.values()].at(-1) ?? "");
}

/** What's under one action: why its key was refused, or who has the shortcut asked for (`shortcut`), to take it over. */
type Problem = { id: string } & ({ why: string } | { shortcut: string; choices: ShortcutChoices; holder: Action });

/** The actions with no shortcut, now or by default. */
const withoutShortcut = () => new Set(BINDABLE.filter((a) => !a.shortcut && !bindingOf(a).shortcut).map((a) => a.id));

/** Settings › Shortcuts: every action a key can run, with its shortcut to change. Those without one are folded away. */
export function Shortcuts({ onSave }: { onSave: (choices: ShortcutChoices) => void }) {
  const choices = useStore((s) => s.p.settings.shortcuts);
  const [recording, setRecording] = useState<string | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  // Which are folded is set as the fold opens or closes: an action keeps its place while it's given a shortcut.
  const [fold, setFold] = useState(() => ({ open: false, ids: withoutShortcut() }));
  const searching = useSearching();
  const found = useFound();

  /** Save `next`, in which `a` has `shortcut`, unless that's another action's: then ask first. */
  const change = (a: Action, shortcut: string | null, next: ShortcutChoices) => {
    const holder = holderOf(choices, shortcut, a.id);
    if (shortcut && holder) return setProblem({ id: a.id, shortcut, choices: next, holder });
    setProblem(null);
    onSave(next);
  };

  const resetAll = () => {
    setProblem(null);
    onSave({});
    toast("Shortcuts reset to defaults", "info", { label: "Undo", run: () => onSave(choices) });
  };

  const row = (a: Action) => {
    const { shortcut, leaveToTerminals } = bindingOf(a);
    const its = problem?.id === a.id ? problem : null;
    const note = shortcut && !inMenu(a) ? "Its shortcut doesn’t work while a web page has the keyboard" : undefined;
    return (
      <>
        <tr className="found">
          <td>
            <span title={note}>{titleOf(a)}</span>
            <span className="shortcut-what">{a.description}</span>
            {isChanged(choices, a) && (
              <button
                className="link small"
                aria-label={`Reset ${titleOf(a)}`}
                onClick={() => change(a, a.shortcut ?? null, withDefaults(choices, a))}
              >
                Reset
              </button>
            )}
          </td>
          <td>
            <ShortcutButton
              name={titleOf(a)}
              shortcut={shortcut}
              recording={recording === a.id}
              onRecording={(on) => {
                if (on) setProblem(null);
                setRecording((now) => (on ? a.id : now === a.id ? null : now));
              }}
              onRefused={(why) => setProblem({ id: a.id, why })}
              onChosen={(s) => change(a, s, withShortcutFor(choices, a, s))}
            />
          </td>
          <td>
            {shortcut && (
              <button
                className={`shortcut-goes ${leaveToTerminals ? "terminal" : ""}`}
                title="In a terminal, who gets the keys. Click to switch."
                aria-label={`${titleOf(a)}: in a terminal, ${leaveToTerminals ? "the terminal" : "Koda"} gets the keys`}
                onClick={() => onSave(withLeaveToTerminals(choices, a, !leaveToTerminals))}
              >
                {leaveToTerminals ? "The terminal" : "Koda"}
              </button>
            )}
          </td>
        </tr>
        {its && (
          <tr className="shortcut-problem">
            <td colSpan={3} role="status">
              {"why" in its ? (
                <div className="error small">{its.why}</div>
              ) : (
                <div className="shortcut-clash">
                  <span>
                    {shortcutLabel(its.shortcut)} is taken by &ldquo;{titleOf(its.holder)}&rdquo;, which would be left
                    without a shortcut.
                  </span>
                  <button
                    onClick={() => {
                      setProblem(null);
                      onSave(its.choices);
                    }}
                  >
                    Take it over
                  </button>
                  <button onClick={() => setProblem(null)}>Cancel</button>
                </div>
              )}
            </td>
          </tr>
        )}
      </>
    );
  };

  const table = (actions: Action[], grouped = false) => (
    <table className="shortcut-table">
      <thead>
        <tr>
          <th>Action</th>
          <th>Shortcut</th>
          <th title="With the focus in the floating terminal, who gets the keys">In a terminal</th>
        </tr>
      </thead>
      <tbody>
        {actions.map((a, i) => {
          const group = GROUP_OF.get(a.id);
          return (
            <Fragment key={a.id}>
              {grouped && group !== (i ? GROUP_OF.get(actions[i - 1].id) : undefined) && (
                <tr className="shortcut-group">
                  <th colSpan={3} scope="rowgroup">
                    {group}
                  </th>
                </tr>
              )}
              {row(a)}
            </Fragment>
          );
        })}
      </tbody>
    </table>
  );

  if (searching) {
    const matching = BINDABLE.filter((a) => {
      const { shortcut } = bindingOf(a);
      return found(titleOf(a), a.description, shortcut, shortcut && shortcutLabel(shortcut));
    });
    return <Block>{matching.length > 0 && table(matching)}</Block>;
  }
  const count = fold.ids.size;
  return (
    <>
      <Block place="shortcuts">
        {table(
          BINDABLE.filter((a) => !fold.ids.has(a.id)),
          true,
        )}
        {count > 0 && (
          <div className="shortcut-more">
            <button
              className="link small"
              aria-expanded={fold.open}
              onClick={() => setFold({ open: !fold.open, ids: withoutShortcut() })}
            >
              {fold.open ? "Hide" : "Show"} {count} action{count === 1 ? "" : "s"} without a shortcut
            </button>
          </div>
        )}
        {fold.open && table(BINDABLE.filter((a) => fold.ids.has(a.id)))}
      </Block>
      <button disabled={!Object.keys(choices).length} onClick={resetAll}>
        Reset all shortcuts
      </button>
    </>
  );
}

/** An action's shortcut. A click records another: the next keys pressed, ⌫ for none, Esc or a click to leave it. */
function ShortcutButton({
  name,
  shortcut,
  recording,
  onRecording,
  onRefused,
  onChosen,
}: {
  name: string;
  shortcut: string | null;
  recording: boolean;
  onRecording: (on: boolean) => void;
  onRefused: (why: string) => void;
  onChosen: (shortcut: string | null) => void;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const [chosen, setChosen] = useState(false);
  const on = useRef({ onRecording, onRefused, onChosen });
  useEffect(() => {
    on.current = { onRecording, onRefused, onChosen };
  });

  useEffect(() => {
    if (!recording) return;
    const failed = (e: unknown) => toast(`Couldn't change the app menu: ${String(e)}`, "error");
    void recordKeys(true).catch(failed);
    let done = false;
    const stop = () => on.current.onRecording(false);
    // The keys are still down: held, they would repeat, and run the action they were just given. So it ends as one goes up.
    const choose = (s: string | null) => {
      done = true;
      setChosen(true);
      on.current.onChosen(s);
    };
    const onKey = (e: KeyboardEvent) => {
      const plain = !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey;
      if (e.key === "Tab" && !done && !e.metaKey && !e.ctrlKey && !e.altKey) return stop();
      e.preventDefault();
      e.stopPropagation();
      if (done || e.repeat || MODIFIER_KEYS.includes(e.key)) return;
      if (plain && e.key === "Escape") return stop();
      if (plain && (e.key === "Backspace" || e.key === "Delete")) return choose(null);
      const pressed = shortcutFrom(e);
      const why = pressed ? refusal(pressed) : "Koda can’t use that key in a shortcut.";
      if (why) on.current.onRefused(why);
      else choose(pressed);
    };
    const onKeyUp = () => {
      if (done) stop();
    };
    const onPointer = (e: PointerEvent) => {
      // A click on the button itself stops it there.
      if (!button.current?.contains(e.target as Node)) stop();
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("pointerdown", onPointer, true);
    window.addEventListener("blur", stop);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("pointerdown", onPointer, true);
      window.removeEventListener("blur", stop);
      setChosen(false);
      void recordKeys(false).catch(failed);
    };
  }, [recording]);

  const waiting = recording && !chosen;
  return (
    <button
      ref={button}
      className={`shortcut-button ${waiting ? "recording" : shortcut ? "" : "dim"}`}
      title={waiting ? "⌫ for no shortcut, Esc to leave it as it is" : "Change this shortcut"}
      aria-label={`${name}: ${waiting ? "press the new shortcut" : shortcut ? shortcutLabel(shortcut) : "no shortcut"}`}
      onClick={() => onRecording(!recording)}
    >
      {waiting ? "Press keys…" : shortcut ? shortcutLabel(shortcut) : "None"}
    </button>
  );
}
