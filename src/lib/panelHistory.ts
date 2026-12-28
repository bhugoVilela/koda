/** Back and Forward in the side panel and browser tabs: where each webview can go, and what the buttons do. */

import type { Pane, PaneHistory, Site } from "./native";
import type { PanelItem, Runtime } from "./store";

const NOWHERE: PaneHistory = { back: false, forward: false };

const paneKey = (pane: Pane) => (typeof pane === "object" ? `tab:${pane.tab}` : pane);

/** Where a webview can go in its own history, as last heard. */
export const historyOf = (histories: Runtime["paneHistory"], pane: Pane) => histories[paneKey(pane)] ?? NOWHERE;

/** With what a webview can do now; one with nowhere to go (new, or closed) isn't kept. */
export function withHistory(histories: Runtime["paneHistory"], pane: Pane, { back, forward }: PaneHistory) {
  const { [paneKey(pane)]: before, ...others } = histories;
  if ((before?.back ?? false) === back && (before?.forward ?? false) === forward) return histories;
  return back || forward ? { ...others, [paneKey(pane)]: { back, forward } } : others;
}

/** The site whose webview shows a panel page, or null for our own pages. */
export const siteOf = (item: PanelItem | undefined): Site | null =>
  item?.kind === "github" || item?.kind === "jira" || item?.kind === "web" ? item.kind : null;

/**
 * What the side panel's Back and Forward do now. Back goes through the web page's own history first, then to the panel
 * page before it; Forward is the web page's history only.
 */
export function panelMoves(r: Pick<Runtime, "panel" | "paneHistory">) {
  const site = siteOf(r.panel.stack.at(-1));
  const history = site ? historyOf(r.paneHistory, site) : NOWHERE;
  return {
    site,
    back: history.back ? ("page" as const) : r.panel.stack.length > 1 ? ("panel" as const) : null,
    forward: history.forward,
  };
}
