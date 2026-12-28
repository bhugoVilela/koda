import { useEffect, useRef, useState } from "react";
import { ptyResize, ptyStoryClaude, ptyWrite } from "../lib/native";
import type { InAppLaunch } from "../lib/stories";
import { listenFileDrops, pastePaths } from "./fileDrop";
import { metaKeys, openTerminal } from "./xterm";

/**
 * Claude Code in a terminal drawn here, running on the native side. It keeps
 * running when this goes away (another tab, a reload); coming back replays
 * its recent output and redraws it.
 */
export function ClaudeTerminal({
  story,
  launch,
  onExit,
  onFailed,
}: {
  story: string;
  launch: InAppLaunch;
  onExit: () => void;
  /** It couldn't be started at all. */
  onFailed: (e: unknown) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [exited, setExited] = useState(false);
  const [dropping, setDropping] = useState(false);
  const exit = useRef(onExit);
  const failed = useRef(onFailed);
  useEffect(() => {
    exit.current = onExit;
    failed.current = onFailed;
  });

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const { session } = launch;
    const { term, fit } = openTerminal(el);

    setExited(false);
    let alive = true;
    const send = (data: string) => void ptyWrite(session, data).catch(() => null);
    term.onData(send);
    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== "keydown") return true;
      // Shift-Enter: a new line in Claude's prompt (what Option-Enter sends).
      if (e.key === "Enter" && e.shiftKey && !e.metaKey) {
        e.preventDefault();
        send("\x1b\r");
        return false;
      }
      // Text is pasted; an image on the clipboard is for Claude to read itself (Ctrl-V).
      return metaKeys(term, e, () => send("\x16"));
    });

    // Keep the native terminal the same size as the one drawn here.
    let last = { cols: term.cols, rows: term.rows };
    const resize = () => {
      if (!el.offsetWidth || !el.offsetHeight) return;
      fit.fit();
      if (term.cols === last.cols && term.rows === last.rows) return;
      last = { cols: term.cols, rows: term.rows };
      void ptyResize(session, term.cols, term.rows).catch(() => null);
    };
    const ro = new ResizeObserver(resize);

    // Files dropped from Finder: the terminal gets their paths.
    const stopDrops = listenFileDrops(el, setDropping, (paths) => pastePaths(term, paths));
    ro.observe(el);

    ptyStoryClaude({ story, ...launch, cols: term.cols, rows: term.rows }, (e) => {
      if (!alive) return;
      if (e.kind === "data") term.write(e.text);
      else {
        setExited(true);
        exit.current();
      }
    })
      .then((wasRunning) => {
        if (!alive) return;
        term.focus();
        // Already running: its screen was replayed; a size change makes Claude Code draw it afresh.
        if (wasRunning) {
          void ptyResize(session, term.cols, Math.max(2, term.rows - 1)).then(() =>
            setTimeout(() => void ptyResize(session, term.cols, term.rows), 60),
          );
        }
      })
      .catch((e) => alive && failed.current(e));

    return () => {
      alive = false;
      ro.disconnect();
      stopDrops();
      term.dispose();
    };
    // A new launch is a new terminal; the story never changes for one.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [launch]);

  return (
    <div className={`claude-terminal ${dropping ? "dropping" : ""}`}>
      <div className="claude-terminal-box" ref={box} />
      {exited && <div className="claude-terminal-exited dim small">Claude Code has exited.</div>}
    </div>
  );
}
