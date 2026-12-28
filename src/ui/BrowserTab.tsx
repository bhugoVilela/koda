import { openUrl } from "@tauri-apps/plugin-opener";
import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { type Bounds, panelBounds, panelGo, panelHide, panelReload, panelShow, panelUrl } from "../lib/native";
import { historyOf } from "../lib/panelHistory";
import { tooltip } from "../lib/runActions";
import { type Tab, toast, useStore } from "../lib/store";
import { Address } from "./AddressField";

type BrowserTab = Extract<Tab, { kind: "browser" }>;

/**
 * A web page in a tab, moved there from the side panel or opened from an address (⌘L): a bar with back, forward,
 * reload, its address and Open in browser, and under it an empty box that the
 * tab's native webview is placed over, as the side panel does. Mounted only
 * while the tab is in front, so a tab loads its page when first shown; leaving
 * it hides (and suspends) the webview, which is unloaded after a while and
 * reopens where it was.
 *
 * The webview is native, so it would cover anything of ours drawn over it:
 * it stops short of the side panel, the floating terminal and toasts, and
 * hides while a dialog or a menu is open.
 */
export function BrowserTabPage({ tab }: { tab: BrowserTab }) {
  const pane = useMemo(() => ({ tab: tab.id }), [tab.id]);
  const history = useStore((s) => historyOf(s.r.paneHistory, pane));
  const covered = useStore((s) => s.r.modals > 0 || s.r.menus > 0);
  const panelOpen = useStore((s) => s.r.panel.open && s.r.panel.stack.length > 0);
  const panelWidth = useStore((s) => s.p.settings.panelWidth);
  const terminalOpen = useStore((s) => s.r.terminal.open);
  const toasts = useStore((s) => s.r.toasts.length);
  const body = useRef<HTMLDivElement>(null);
  // Where to open it if its webview isn't there: it follows the page (views.ts, listenForBrowserTabs).
  const url = useRef(tab.url);
  url.current = tab.url;

  const bounds = (): Bounds | null => {
    const el = body.current;
    if (!el) return null;
    const r = el.getBoundingClientRect();
    let right = r.right;
    let bottom = r.bottom;
    const side = document.querySelector(".side-panel");
    if (side) right = Math.min(right, side.getBoundingClientRect().left);
    const terminal = document.querySelector(".shell-terminal:not([hidden])");
    if (terminal) bottom = Math.min(bottom, terminal.getBoundingClientRect().top - 10);
    const shownToasts = document.querySelector(".toasts");
    if (shownToasts?.childElementCount) bottom = Math.min(bottom, shownToasts.getBoundingClientRect().top - 10);
    return { x: r.left, y: r.top, width: Math.max(1, right - r.left), height: Math.max(1, bottom - r.top) };
  };

  useLayoutEffect(() => {
    if (covered) return;
    const b = bounds();
    if (!b) return;
    panelShow(pane, url.current, b, true).catch((e) => toast(`Tab: ${e}`, "error"));
    // Hidden webviews are suspended natively, and unloaded after a while.
    return () => void panelHide(pane).catch(() => null);
  }, [covered, pane]);

  useEffect(() => {
    if (covered || !body.current) return;
    const update = () => {
      const b = bounds();
      if (b) void panelBounds(pane, b).catch(() => null);
    };
    // After the side panel, terminal or toasts have laid out.
    const frame = requestAnimationFrame(update);
    const ro = new ResizeObserver(update);
    ro.observe(body.current);
    const terminal = document.querySelector(".shell-terminal");
    if (terminal) ro.observe(terminal);
    window.addEventListener("resize", update);
    return () => {
      cancelAnimationFrame(frame);
      ro.disconnect();
      window.removeEventListener("resize", update);
    };
  }, [covered, pane, panelOpen, panelWidth, terminalOpen, toasts]);

  return (
    <div className="browser-tab">
      <div className="browser-bar">
        <button
          className="icon"
          title={tooltip("page-back")}
          disabled={!history.back}
          onClick={() => void panelGo(pane, -1).catch(() => null)}
        >
          ←
        </button>
        <button
          className="icon"
          title={tooltip("page-forward")}
          disabled={!history.forward}
          onClick={() => void panelGo(pane, 1).catch(() => null)}
        >
          →
        </button>
        <button
          className="icon"
          title={tooltip("reload-page")}
          onClick={() => void panelReload(pane).catch(() => null)}
        >
          ↻
        </button>
        <Address at="tab" url={tab.url} />
        <button
          className="icon"
          title="Open in browser"
          onClick={async () => void openUrl((await panelUrl(pane).catch(() => null)) ?? tab.url)}
        >
          ↗
        </button>
      </div>
      <div className="panel-body" ref={body}>
        {covered ? (
          <div className="dim small pad">Hidden while a dialog or menu is open</div>
        ) : (
          // The webview covers this once its page has drawn.
          <div className="panel-loading dim">
            <span className="spinner" /> Loading…
          </div>
        )}
      </div>
    </div>
  );
}

/** A browser tab's label: its page's title, or its address until it has one. */
export function browserTabLabel(tab: BrowserTab) {
  const address = tab.url.replace(/^https?:\/\//, "");
  return { text: tab.title || address, title: tab.title ? `${tab.title}\n${tab.url}` : tab.url };
}
