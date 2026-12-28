import { useEffect, useRef, useState } from "react";
import { actionGroups, type KeyGroup, LOCAL_KEYS, searchKeys } from "../lib/keys";
import { setRuntime, useStore } from "../lib/store";
import { openTab } from "../lib/views";
import { Modal } from "./common";

/** Help › Keyboard Shortcuts: every action and key, to look up. A shortcut goes to Settings › Shortcuts, to change it. */
export function KeyboardShortcuts() {
  const open = useStore((s) => s.r.showingKeys);
  return open ? <Keys onClose={() => setRuntime((r) => ({ ...r, showingKeys: false }))} /> : null;
}

function Keys({ onClose }: { onClose: () => void }) {
  // actionGroups reads them from the store too: re-render when they change.
  useStore((s) => s.p.settings.shortcuts);
  const [query, setQuery] = useState("");
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    // What had the keyboard, often a Claude's terminal, has it again after.
    const before = document.activeElement;
    input.current?.focus();
    return () => {
      if (before instanceof HTMLElement && before.isConnected) before.focus({ preventScroll: true });
    };
  }, []);

  const actions = searchKeys(actionGroups(), query);
  const local = searchKeys(LOCAL_KEYS, query);
  const toSettings = () => {
    onClose();
    openTab({ kind: "settings", section: "shortcuts" });
  };

  return (
    <Modal title="Keyboard Shortcuts" onClose={onClose}>
      {/* The screen under it has keys of its own; only Esc is for the dialog. */}
      <div className="keys" onKeyDown={(e) => e.key !== "Escape" && e.stopPropagation()}>
        <input
          ref={input}
          className="keys-search"
          aria-label="Search shortcuts"
          placeholder="Search by name or key"
          spellCheck={false}
          autoCorrect="off"
          autoCapitalize="off"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <div className="keys-list">
          {actions.map((g) => (
            <Group key={g.title} group={g} onShortcut={toSettings} />
          ))}
          {local.length > 0 && (
            <>
              <h3 className="keys-part">On one screen</h3>
              <p className="dim small">These work only where they’re listed, and can’t be changed.</p>
              {local.map((g) => (
                <Group key={g.title} group={g} />
              ))}
            </>
          )}
          {!actions.length && !local.length && <p className="dim">Nothing matches “{query.trim()}”.</p>}
        </div>
      </div>
    </Modal>
  );
}

/** `onShortcut`: its shortcuts can be changed, by a click on one. */
function Group({ group, onShortcut }: { group: KeyGroup; onShortcut?: () => void }) {
  return (
    <section className="keys-group">
      <h4>{group.title}</h4>
      <ul>
        {group.rows.map((r) => (
          <li key={r.id}>
            <div>
              {r.title}
              {r.description && <div className="dim small">{r.description}</div>}
              {r.leaveToTerminals && (
                <div className="dim small">Left to the floating terminal while you type there</div>
              )}
            </div>
            {onShortcut ? (
              <button
                className={`keys-shortcut ${r.shortcut ? "" : "dim"}`}
                title="Change it in Settings › Shortcuts"
                aria-label={`${r.title}: ${r.shortcut ?? "no shortcut"}. Change it in Settings`}
                onClick={onShortcut}
              >
                {r.shortcut ?? "None"}
              </button>
            ) : (
              <kbd>{r.shortcut}</kbd>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
