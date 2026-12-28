import { describe, expect, it, vi } from "vitest";

vi.mock("./native", () => ({ collectRules: vi.fn(), kill: vi.fn(), spawn: vi.fn() }));
const { accessArgs } = await import("./claude");
const { DEFAULT_SETTINGS } = await import("./store");
const { SETTINGS } = await import("./settingsList");

const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

describe("accessArgs", () => {
  it("only reads by default", () => {
    expect(DEFAULT_SETTINGS.quickFullAccess || DEFAULT_SETTINGS.deepFullAccess).toBe(false);
    const args = accessArgs(false);
    expect(after(args, "--permission-mode")).toBe("dontAsk");
    expect(after(args, "--tools")).toBe("Read,Grep,Glob,Bash");
    expect(args).toContain("--strict-mcp-config");
    // Allowing git by prefix lets `git grep -O<command>` run anything.
    expect(args.filter((a) => a.startsWith("Bash(git"))).toEqual([]);
  });

  it("runs like any other Claude with full access", () => {
    const args = accessArgs(true);
    expect(after(args, "--permission-mode")).toBe("bypassPermissions");
    for (const limit of ["--tools", "--allowedTools", "--strict-mcp-config", "--disable-slash-commands"])
      expect(args).not.toContain(limit);
  });

  it("never loads the settings a PR brings", () => {
    expect(after(accessArgs(false), "--setting-sources")).toBe("");
    expect(after(accessArgs(true), "--setting-sources")).toBe("user");
  });

  it("can't be changed by a Claude", () => {
    expect(SETTINGS.filter((s) => /access/i.test(s.id + s.description))).toEqual([]);
  });
});
