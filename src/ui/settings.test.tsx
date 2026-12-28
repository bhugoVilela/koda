import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

// Server rendering asks stores for a snapshot of its own, which the app's have no use for.
vi.mock("react", async (original) => ({
  ...(await original<object>()),
  useSyncExternalStore: (_: unknown, get: () => unknown) => get(),
}));

import { matchesFilter, placeAnchor, saveSetting, SETTINGS_PAGES, SETTINGS_PLACES } from "../lib/settingsList";
import { Row, SettingsFilter } from "./SettingRow";
import { Settings } from "./Settings";

describe("Settings", () => {
  it("has a place on the page for everything open-settings can go to", () => {
    const page = renderToStaticMarkup(<Settings />);
    expect([...SETTINGS_PLACES].sort()).toEqual(
      // The ids it has had since it had sections: Claudes and the docs use them.
      ["folders", "general", "instructions", "jira", "reviews", "setup", "shortcuts", "storage", "tabs", "updates"],
    );
    for (const id of SETTINGS_PLACES) expect(page.split(`id="${placeAnchor(id)}"`)).toHaveLength(2);
  });

  it("shows one page, with the others there but hidden", () => {
    const pages = renderToStaticMarkup(<Settings section="jira" />).match(/<section[^>]*>/g)!;
    expect(pages).toHaveLength(SETTINGS_PAGES.length);
    expect(pages.filter((p) => !p.includes("hidden")).join()).toContain('aria-label="General"');
    expect(pages.filter((p) => p.includes("hidden"))).toHaveLength(SETTINGS_PAGES.length - 1);
  });

  it("offers a role's summary text, and Koda's back once it's changed", () => {
    const resets = () => renderToStaticMarkup(<Settings />).split("Reset to default<").length - 1;
    expect(renderToStaticMarkup(<Settings />)).toContain('aria-label="Planner: When its conversation is compacted"');
    expect(resets()).toBe(0);
    // Saving is put off with a timer: never let it write.
    vi.stubGlobal("window", { setTimeout: () => 0 });
    saveSetting("taskCompaction", "x".repeat(10_001));
    expect(resets()).toBe(1);
    expect(renderToStaticMarkup(<Settings />)).toContain("1 character too long");
    saveSetting("taskCompaction", null);
    expect(renderToStaticMarkup(<Settings />)).not.toContain("too long");
    vi.unstubAllGlobals();
  });

  it("has every heading of the shortcuts, once", () => {
    const page = renderToStaticMarkup(<Settings />);
    for (const title of ["Opening", "Showing", "Assistant", "Going back and forward", "Window and help"])
      expect(page.split(`scope="rowgroup">${title}<`)).toHaveLength(2);
  });

  it("filters by every word, in any case and order", () => {
    expect(matchesFilter("", ["Quick review"])).toBe(true);
    expect(matchesFilter(" REVIEW quick ", ["Quick review", undefined])).toBe(true);
    expect(matchesFilter("quick jira", ["Quick review"])).toBe(false);
  });

  it("hides a row the search leaves out, without taking out its field", () => {
    const row = (query: string) =>
      renderToStaticMarkup(
        <SettingsFilter value={{ query, section: "Folders" }}>
          <Row title="Clone into" help={<>Where they go</>} more="On this Mac">
            <input />
          </Row>
        </SettingsFilter>,
      );
    for (const found of ["", "clone", "folders", "where", "mac"]) expect(row(found)).not.toContain('hidden=""');
    expect(row("jira")).toContain('hidden=""');
    expect(row("jira")).toContain("<input");
  });
});
