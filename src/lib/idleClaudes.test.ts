import { describe, expect, it } from "vitest";
import { terminalsInFront } from "./idleClaudes";
import { CLOSED_TERMINAL } from "./shellTerminal";

const launch = (session: string) => ({ session, prompt: null, addDirs: [], cwd: null });
const drawer = (session: string, hidden = false) => ({ launch: launch(session), ended: false, hidden });

describe("terminalsInFront", () => {
  const planDrawer = { a: drawer("s-a"), b: drawer("s-b") };

  it("is the shown plan's conversation, not another plan's", () => {
    expect(terminalsInFront({ activeTab: "story:a", planDrawer, terminal: CLOSED_TERMINAL })).toEqual(["s-a"]);
    expect(terminalsInFront({ activeTab: "board", planDrawer, terminal: CLOSED_TERMINAL })).toEqual([]);
  });

  it("leaves out a closed drawer's, and a plan that never opened one", () => {
    const closed = { a: drawer("s-a", true) };
    expect(terminalsInFront({ activeTab: "story:a", planDrawer: closed, terminal: CLOSED_TERMINAL })).toEqual([]);
    expect(terminalsInFront({ activeTab: "story:c", planDrawer, terminal: CLOSED_TERMINAL })).toEqual([]);
  });

  it("adds the floating terminal's tab while it's open", () => {
    const terminal = { open: true, tabs: [{ id: "shell-1" }, { id: "shell-2" }], active: "shell-2" };
    expect(terminalsInFront({ activeTab: "story:a", planDrawer, terminal })).toEqual(["s-a", "shell-2"]);
    expect(terminalsInFront({ activeTab: "board", planDrawer, terminal: { ...terminal, open: false } })).toEqual([]);
  });
});
