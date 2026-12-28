/**
 * The menu under the input while a `/` command is typed: the commands that
 * match, or after `/model `, the models. Keyboard-first (↑↓, Tab, ⏎, esc in
 * AssistantBar.tsx); a click works too. It renders only what it's given.
 */
import { useEffect, useRef } from "react";
import { Shortcut } from "../../ui/common";
import type { ModelOption } from "../model";
import type { BarCommand } from "./commands";
import { isChosen } from "./commands";

export type Menu =
  | { mode: "commands"; items: BarCommand[] }
  | { mode: "models"; items: ModelOption[] }
  /** A `/word` that isn't one of the bar's commands: it goes to Claude as words. */
  | { mode: "none"; name: string };

export function SlashMenu({
  menu,
  selected,
  busy,
  chosenModel,
  onPick,
  onHover,
}: {
  menu: Menu;
  selected: number;
  /** A turn is in progress: Claude Code's own commands wait for it. */
  busy: boolean;
  /** The model chosen now ("" for Claude Code's default). */
  chosenModel: string;
  onPick: (index: number) => void;
  onHover: (index: number) => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    list.current?.querySelector<HTMLElement>(".sel")?.scrollIntoView({ block: "nearest" });
  }, [selected, menu]);

  if (menu.mode === "none")
    return (
      <div className="asst-menu">
        <div className="asst-menu-empty">
          No command <code>/{menu.name}</code> here · <kbd>⏎</kbd> sends it to Claude as words
        </div>
      </div>
    );

  const head = menu.mode === "models" ? "Model, for this and later conversations" : "Commands";
  return (
    <div className="asst-menu" role="listbox" aria-label={head} ref={list}>
      <div className="asst-menu-head">{head}</div>
      {menu.mode === "commands" &&
        menu.items.map((c, i) => {
          const waits = busy && c.kind === "claude";
          return (
            <div
              key={c.name}
              role="option"
              aria-selected={i === selected}
              aria-disabled={waits}
              className={`asst-menu-item${i === selected ? " sel" : ""}${waits ? " waits" : ""}`}
              onMouseDown={(e) => e.preventDefault()}
              onMouseMove={() => i !== selected && onHover(i)}
              onClick={() => onPick(i)}
            >
              <span className="name">
                /{c.name}
                {c.hint && <span className="hint"> {c.hint}</span>}
              </span>
              <span className="desc">{waits ? "After Claude's turn" : c.description}</span>
              {c.action && <Shortcut of={c.action} />}
            </div>
          );
        })}
      {menu.mode === "models" &&
        (menu.items.length ? (
          menu.items.map((m, i) => (
            <div
              key={m.value}
              role="option"
              aria-selected={i === selected}
              className={`asst-menu-item${i === selected ? " sel" : ""}`}
              onMouseDown={(e) => e.preventDefault()}
              onMouseMove={() => i !== selected && onHover(i)}
              onClick={() => onPick(i)}
            >
              <span className="name model">{m.name}</span>
              <span className="desc">{m.description}</span>
              {isChosen(m, chosenModel) && <span className="check">✓</span>}
            </div>
          ))
        ) : (
          <div className="asst-menu-empty">No model by that name</div>
        ))}
    </div>
  );
}
