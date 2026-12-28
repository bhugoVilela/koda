import { getCurrentWebview } from "@tauri-apps/api/webview";
import type { Terminal } from "@xterm/xterm";
import { shellEscape } from "../lib/text";

/**
 * Files dragged from Finder arrive as the window's native drop events, with
 * their paths, never as the page's own. This follows them for one element:
 * `onHover` says whether a drag is over it, `onDrop` gets the paths dropped on
 * it. Only the element drawn at the pointer counts, so one that's hidden, or
 * covered by another (the floating terminal over the plan's drawer), takes
 * nothing. Returns what stops listening.
 */
export function listenFileDrops(
  el: HTMLElement,
  onHover: (over: boolean) => void,
  onDrop: (paths: string[]) => void,
): () => void {
  // Tauri calls the events' positions physical pixels, but on macOS wry passes the window's
  // points (draggingLocation, unscaled), which are already CSS pixels. Scaling them there put a
  // Retina drop at half its place: still inside the tall drawer, above the floating terminal.
  const scale = /Mac/.test(navigator.userAgent) ? 1 : window.devicePixelRatio || 1;
  const over = ({ x, y }: { x: number; y: number }) => {
    const hit = document.elementFromPoint(x / scale, y / scale);
    return !!hit && el.contains(hit);
  };
  let alive = true;
  const unlisten = getCurrentWebview().onDragDropEvent((e) => {
    if (!alive) return;
    const p = e.payload;
    if (p.type === "leave") onHover(false);
    else if (p.type === "enter" || p.type === "over") onHover(over(p.position));
    else if (p.type === "drop") {
      onHover(false);
      if (p.paths.length && over(p.position)) onDrop(p.paths);
    }
  });
  return () => {
    alive = false;
    void unlisten.then((off) => off());
  };
}

/**
 * Dropped files' paths into a terminal, as iTerm does it: escaped, with a
 * space after. Claude Code turns a pasted image path into an attachment.
 */
export function pastePaths(term: Terminal, paths: string[]) {
  term.paste(paths.map(shellEscape).join(" ") + " ");
  term.focus();
}
