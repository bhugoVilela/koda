import { getCurrentWebview } from "@tauri-apps/api/webview";
import type { Terminal } from "@xterm/xterm";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  closeTerminalTab,
  openTerminalTab,
  renameTerminalTab,
  restoreTerminalTabs,
  showTerminalTab,
  toggleTerminal,
} from "../lib/app";
import { ptyKill, ptyResize, ptyShell, ptyShells, ptyWrite, type ShellInfo } from "../lib/native";
import {
  CANCEL_RENAME,
  clampHeight,
  editedLabel,
  TAB_NAME_INPUT,
  tabLabel,
  type TerminalTab,
} from "../lib/shellTerminal";
import { withShortcut } from "../lib/runActions";
import { getState, toast, useStore } from "../lib/store";
import { listenFileDrops, pastePaths } from "./fileDrop";
import { kittyKeyboard, metaKeys, openTerminal } from "./xterm";

/** A height the user dragged to, kept for next time. */
const HEIGHT_KEY = "koda.terminalHeight";

/**
 * The floating terminal: tabs of the user's login shells, over the bottom of
 * the window's main area (left of the side panel, which is a native view and
 * would cover it). A tab's terminal appears the first time it's shown and
 * stays mounted after, hidden, so its shell and scrollback carry on whatever
 * the app's tab. After a reload, the tabs whose shells are running come back.
 */
export function ShellTerminal() {
  useEffect(() => {
    void restoreTerminalTabs();
  }, []);
  return <FloatingShell />;
}

interface Controls {
  term: Terminal;
  /** Start the shell (a fresh one when it has exited), or attach to the one running. */
  start: () => void;
  /** End the shell and start a new one. */
  restart: () => void;
  ended: () => boolean;
}

function FloatingShell() {
  const { open, tabs, active } = useStore((s) => s.r.terminal);
  const panelOpen = useStore((s) => s.r.panel.open && s.r.panel.stack.length > 0);
  const panelWidth = useStore((s) => s.p.settings.panelWidth);
  const frame = useRef<HTMLDivElement>(null);
  const controls = useRef(new Map<string, Controls>());
  const [exited, setExited] = useState<Record<string, boolean>>({});
  const [live, setLive] = useState<Record<string, ShellInfo>>({});
  const [height, setHeight] = useState<number | null>(() => Number(localStorage.getItem(HEIGHT_KEY)) || null);
  // Where the focus was before the terminal took it, to give it back on hiding.
  const before = useRef<Element | null>(null);
  // The tabs shown at least once: their terminals stay mounted.
  const [shown, setShown] = useState<ReadonlySet<string>>(() => new Set());
  // The tab whose name is being edited.
  const [renaming, setRenaming] = useState<string | null>(null);
  if (open && active && !shown.has(active)) setShown(new Set(shown).add(active));

  const onExited = useCallback(
    (id: string, ended: boolean) => setExited((e) => (!!e[id] === ended ? e : { ...e, [id]: ended })),
    [],
  );
  const focusActive = () =>
    requestAnimationFrame(() => {
      const id = getState().r.terminal.active;
      if (id) controls.current.get(id)?.term.focus();
    });

  // Keys typed here are the shell's: the app's own shortcuts, listening on the window, don't see
  // them (Escape would close the side panel, say). ⌘ shortcuts still reach the app.
  useEffect(() => {
    const outer = frame.current;
    if (!outer) return;
    const keep = (e: KeyboardEvent) => {
      if (!e.metaKey) e.stopPropagation();
    };
    outer.addEventListener("keydown", keep);
    return () => outer.removeEventListener("keydown", keep);
  }, []);

  useEffect(() => {
    if (open) {
      before.current = document.activeElement;
      return;
    }
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && frame.current?.contains(focused)) focused.blur();
    const prev = before.current;
    before.current = null;
    if (prev instanceof HTMLElement && prev.isConnected && prev !== document.body && !frame.current?.contains(prev)) {
      prev.focus();
    }
  }, [open]);

  // Showing a tab focuses it; one whose shell has exited starts a new shell.
  useEffect(() => {
    if (!open || !active) return;
    // From a side panel page (the menu's Ctrl-\, say), the keyboard is in that webview: bring it here.
    void getCurrentWebview()
      .setFocus()
      .catch(() => null);
    const c = controls.current.get(active);
    if (c?.ended()) c.start();
    const raf = requestAnimationFrame(() => controls.current.get(active)?.term.focus());
    return () => cancelAnimationFrame(raf);
  }, [open, active]);

  // Each tab's folder and foreground program, while the terminal is shown.
  useEffect(() => {
    if (!open || !tabs.length) return;
    const read = () =>
      void ptyShells()
        .then((list) => setLive(Object.fromEntries(list.map((s) => [s.id, s]))))
        .catch(() => null);
    read();
    const timer = setInterval(read, 1500);
    return () => clearInterval(timer);
  }, [open, tabs]);

  const startDrag = (e: React.PointerEvent) => {
    const area = frame.current?.parentElement?.getBoundingClientRect();
    if (!area) return;
    const grip = e.currentTarget as HTMLElement;
    grip.setPointerCapture(e.pointerId);
    let h: number | null = null;
    const move = (ev: PointerEvent) => {
      h = clampHeight(area.bottom - 10 - ev.clientY, area.height);
      setHeight(h);
    };
    const up = () => {
      grip.removeEventListener("pointermove", move);
      grip.removeEventListener("pointerup", up);
      if (h) localStorage.setItem(HEIGHT_KEY, String(h));
    };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("pointerup", up);
  };

  const activeExited = !!active && !!exited[active];
  const cwd = active ? live[active]?.cwd : null;

  return (
    <div
      ref={frame}
      className="shell-terminal"
      role="region"
      aria-label="Terminal"
      hidden={!open}
      style={{
        right: panelOpen ? panelWidth + 10 : 10,
        height: height ? `min(${height}px, calc(100% - 40px))` : undefined,
      }}
    >
      <div className="shell-terminal-grip" onPointerDown={startDrag} title="Drag to resize" />
      <div className="shell-terminal-head">
        <div className="shell-terminal-tabs" role="tablist" aria-label="Terminal tabs">
          {tabs.map((t) => {
            const on = t.id === active;
            const name = tabLabel(t, live[t.id]);
            return (
              <div
                key={t.id}
                role="tab"
                aria-selected={on}
                className={`shell-tab${on ? " on" : ""}${exited[t.id] ? " exited" : ""}`}
                title={`${live[t.id]?.cwd ?? t.cwd ?? name} · double-click to rename`}
                onClick={(e) => {
                  showTerminalTab(t.id);
                  // A double-click's second click leaves the focus to the name's input.
                  if (e.detail < 2) focusActive();
                }}
                onDoubleClick={() => setRenaming(t.id)}
              >
                {renaming === t.id ? (
                  <TabNameInput
                    tab={t}
                    shown={name}
                    onDone={(refocus) => {
                      setRenaming(null);
                      if (refocus) focusActive();
                    }}
                  />
                ) : (
                  <span className="shell-tab-name">{name}</span>
                )}
                <button
                  className="shell-tab-close"
                  title={withShortcut("close-panel-or-tab", "Close this tab and end its shell")}
                  aria-label={`Close ${name}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    closeTerminalTab(t.id);
                    focusActive();
                  }}
                >
                  ×
                </button>
              </div>
            );
          })}
          <button
            className="icon"
            title={withShortcut("new-plan", "New tab")}
            aria-label="New tab"
            onClick={() => openTerminalTab()}
          >
            +
          </button>
        </div>
        <span className="shell-terminal-cwd" title={cwd ?? undefined}>
          {activeExited ? "The shell has exited: press any key for a new one" : (cwd ?? "")}
        </span>
        <button
          className="icon"
          title="End this tab's shell and start a new one"
          aria-label="New shell"
          onClick={() => active && controls.current.get(active)?.restart()}
        >
          ↻
        </button>
        <button
          className="icon"
          title={`${withShortcut("toggle-terminal", "Hide")}: the shells keep running`}
          aria-label="Hide the terminal"
          onClick={() => toggleTerminal()}
        >
          ⌄
        </button>
      </div>
      {tabs
        .filter((t) => shown.has(t.id))
        .map((t) => (
          <ShellTab key={t.id} tab={t} visible={t.id === active} controls={controls} onExited={onExited} />
        ))}
    </div>
  );
}

/**
 * A tab's name, edited in its tab. Enter or clicking away saves it; Escape
 * (or ⌘W) leaves it as it was, as does an unchanged name. Emptied, the tab
 * goes back to its automatic name. `onDone(refocus)`: Enter and Escape give
 * the keyboard back to the shell.
 */
function TabNameInput({ tab, shown, onDone }: { tab: TerminalTab; shown: string; onDone: (refocus: boolean) => void }) {
  const [text, setText] = useState(shown);
  const input = useRef<HTMLInputElement>(null);
  // Enter closes the input, and then it blurs: save once.
  const done = useRef(false);
  const finish = (save: boolean, refocus: boolean) => {
    if (done.current) return;
    done.current = true;
    onDone(refocus);
    if (!save) return;
    const label = editedLabel(tab, shown, text);
    if (label !== undefined) renameTerminalTab(tab.id, label);
  };
  const finishRef = useRef(finish);
  useEffect(() => {
    finishRef.current = finish;
  });
  // ⌘W, a menu shortcut, arrives from the menu as this event.
  useEffect(() => {
    const el = input.current;
    if (!el) return;
    const cancel = () => finishRef.current(false, true);
    el.addEventListener(CANCEL_RENAME, cancel);
    return () => el.removeEventListener(CANCEL_RENAME, cancel);
  }, []);
  return (
    <input
      ref={input}
      className={TAB_NAME_INPUT}
      autoFocus
      onFocus={(e) => e.target.select()}
      value={text}
      size={Math.min(32, Math.max(4, text.length + 1))}
      placeholder={shown}
      aria-label="Tab name"
      spellCheck={false}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => finish(true, false)}
      // Clicks in the input stay in it: they don't switch tabs or start another edit.
      onClick={(e) => e.stopPropagation()}
      onAuxClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      // In the capture phase: the terminal's frame stops keys going up to the page, React included.
      // Stopping them here keeps them from the app's shortcuts too. Ctrl-\ is the window's, before this.
      onKeyDownCapture={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") finish(true, true);
        if (e.key === "Escape") finish(false, true);
      }}
    />
  );
}

/** How long a shell's output has to pause for its prompt to be there, and the longest to wait for that. */
const PROMPT_PAUSE_MS = 300;
const PROMPT_WAIT_MS = 5000;

/** One tab's terminal: its shell, started or reattached when it mounts. */
function ShellTab({
  tab: { id, cwd, label, run },
  visible,
  controls,
  onExited,
}: {
  tab: TerminalTab;
  visible: boolean;
  controls: React.RefObject<Map<string, Controls>>;
  onExited: (id: string, ended: boolean) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [dropping, setDropping] = useState(false);
  // The tab's name for its next shell (a restart, or a new one after an exit). Renaming the tab
  // doesn't restart or reattach its shell, so the effect below reads it rather than depending on it.
  const labelRef = useRef(label);
  useEffect(() => {
    labelRef.current = label;
  }, [label]);
  // The command to type at the first prompt; null once it's typed, so a new shell doesn't run it again.
  const toRun = useRef(run ?? null);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const { term, fit } = openTerminal(el);
    let alive = true;
    let ended = false;
    // Each start gets a number: events from a shell that was replaced are dropped.
    let generation = 0;
    const markEnded = (v: boolean) => {
      ended = v;
      onExited(id, v);
    };
    const send = (data: string) => void ptyWrite(id, data).catch(() => null);
    // Claude Code turns this on, which makes Shift-Enter a new line in its prompt.
    const kitty = kittyKeyboard(term, send);
    const typeCommand = () => {
      const command = toRun.current;
      if (!alive || ended || !command) return;
      toRun.current = null;
      send(`${command}\r`);
    };
    let prompt: number | undefined;
    const wait = toRun.current ? window.setTimeout(typeCommand, PROMPT_WAIT_MS) : undefined;

    const start = () => {
      const gen = ++generation;
      markEnded(false);
      kitty.reset();
      ptyShell({ id, cwd, label: labelRef.current, cols: term.cols, rows: term.rows }, (e) => {
        if (!alive || gen !== generation) return;
        if (e.kind === "data") {
          term.write(e.text);
          if (toRun.current) {
            clearTimeout(prompt);
            prompt = window.setTimeout(typeCommand, PROMPT_PAUSE_MS);
          }
        } else {
          markEnded(true);
          term.write("\r\n\x1b[0;2m[The shell has exited. Press any key for a new one.]\x1b[0m\r\n");
        }
      })
        .then((wasRunning) => {
          if (!alive || gen !== generation || !wasRunning) return;
          // Attached after a reload: its output was replayed; a size change makes full-screen programs redraw.
          void ptyResize(id, term.cols, Math.max(2, term.rows - 1)).then(() =>
            setTimeout(() => void ptyResize(id, term.cols, term.rows), 60),
          );
        })
        .catch((e) => {
          if (!alive || gen !== generation) return;
          toast(`Couldn't start the shell: ${e instanceof Error ? e.message : String(e)}`, "error");
          markEnded(true);
        });
    };
    const restart = () => {
      // Drop the old shell's exit before it arrives.
      generation++;
      void ptyKill(id)
        .catch(() => null)
        .then(() => {
          if (!alive) return;
          term.reset();
          start();
          term.focus();
        });
    };

    // After the shell has exited, any key starts a new one (the key itself isn't sent).
    term.onData((data) => (ended ? start() : send(data)));
    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== "keydown") return true;
      // Koda's own shortcuts never get here (src/App.tsx has them first), but those left to terminals do.
      const keys = ended ? null : kitty.key(e);
      if (keys) {
        e.preventDefault();
        send(keys);
        return false;
      }
      return metaKeys(term, e);
    });

    // Keep the native terminal the same size as the one drawn here. Hidden, it has no size: skip.
    let last = { cols: term.cols, rows: term.rows };
    const resize = () => {
      if (!el.offsetWidth || !el.offsetHeight) return;
      fit.fit();
      if (term.cols === last.cols && term.rows === last.rows) return;
      last = { cols: term.cols, rows: term.rows };
      if (!ended) void ptyResize(id, term.cols, term.rows).catch(() => null);
    };
    const ro = new ResizeObserver(resize);
    ro.observe(el);

    // Files dropped from Finder on the tab shown: its shell gets their paths.
    const stopDrops = listenFileDrops(el, setDropping, (paths) => pastePaths(term, paths));

    const registry = controls.current;
    registry.set(id, { term, start, restart, ended: () => ended });
    start();

    return () => {
      // The shell keeps running until its tab is closed; a page that comes back attaches to it.
      alive = false;
      clearTimeout(prompt);
      clearTimeout(wait);
      registry.delete(id);
      ro.disconnect();
      stopDrops();
      term.dispose();
    };
  }, [id, cwd, controls, onExited]);

  return <div className={`shell-terminal-box ${dropping ? "dropping" : ""}`} ref={box} hidden={!visible} />;
}
