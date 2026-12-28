import { describe, expect, it } from "vitest";
import { historyOf, panelMoves, withHistory } from "./panelHistory";
import type { PanelItem } from "./store";

const review: PanelItem = { kind: "review", key: "acme/api#1" };
const github: PanelItem = { kind: "github", url: "https://github.com/acme/api/pull/1" };
const panel = (...stack: PanelItem[]) => ({ open: true, stack });

describe("panelMoves", () => {
  it("goes back through the web page's history first, then to the panel page before it", () => {
    const at = (back: boolean) =>
      panelMoves({ panel: panel(review, github), paneHistory: withHistory({}, "github", { back, forward: false }) });
    expect(at(true).back).toBe("page");
    expect(at(false).back).toBe("panel");
  });

  it("has nowhere to go back to on the first page of the only panel page", () => {
    expect(panelMoves({ panel: panel(github), paneHistory: {} })).toEqual({
      site: "github",
      back: null,
      forward: false,
    });
  });

  it("ignores a hidden webview's history on our own pages", () => {
    const paneHistory = withHistory({}, "github", { back: true, forward: true });
    expect(panelMoves({ panel: panel(github, review), paneHistory })).toEqual({
      site: null,
      back: "panel",
      forward: false,
    });
    expect(panelMoves({ panel: panel({ kind: "jira" }), paneHistory }).back).toBeNull();
  });
});

describe("withHistory", () => {
  it("keeps tabs apart and drops the ones with nowhere to go", () => {
    const one = withHistory({}, { tab: "a" }, { back: true, forward: false });
    expect(historyOf(one, { tab: "a" }).back).toBe(true);
    expect(historyOf(one, { tab: "b" }).back).toBe(false);
    expect(withHistory(one, { tab: "a" }, { back: true, forward: false })).toBe(one);
    expect(withHistory(one, { tab: "a" }, { back: false, forward: false })).toEqual({});
  });
});
