import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  CLAUDE_CODE,
  claudeCodeVersion,
  claudeNotice,
  olderThan,
  readClaudeCode,
  refreshClaudeCode,
} from "./claudeCode";
import { reloadEnv, run } from "./native";
import { setRuntime } from "./store";

vi.mock("./native", () => ({ run: vi.fn(), reloadEnv: vi.fn(async () => undefined) }));

const NOT_FOUND = "claude was not found on the login shell's PATH";
const says = (stdout: string, code = 0, stderr = "") => vi.mocked(run).mockResolvedValue({ code, stdout, stderr });

beforeEach(() => {
  vi.clearAllMocks();
  setRuntime((r) => ({ ...r, claudeCode: null }));
});

describe("olderThan", () => {
  it("compares each part as a number", () => {
    expect(olderThan("2.1.345 (Claude Code)", "2.1.346")).toBe(true);
    expect(olderThan("2.1.346 (Claude Code)", "2.1.346")).toBe(false);
    expect(olderThan("2.1.1000 (Claude Code)", "2.1.346")).toBe(false);
    expect(olderThan("2.0.999", "2.1.346")).toBe(true);
    expect(olderThan("3.0.0", "2.1.346")).toBe(false);
  });

  it("doesn't fail a version it can't read", () => {
    expect(olderThan("Claude Code (dev build)", "2.1.346")).toBe(false);
  });
});

describe("the notice at start", () => {
  it("names what needs a newer version, and how to update", async () => {
    says("2.1.300 (Claude Code)\n");
    const notice = claudeNotice(await readClaudeCode())!;
    expect(notice.title).toContain("2.1.300");
    expect(notice.text).toContain("Plan and task Claudes and the assistant");
    expect(notice.text).toContain(CLAUDE_CODE.min);
    expect(notice.text).toContain("`claude update`");
  });

  it("says how to install a missing one", async () => {
    vi.mocked(run).mockRejectedValue(NOT_FOUND);
    const notice = claudeNotice(await readClaudeCode())!;
    expect(notice.title).toContain("isn't installed");
    expect(notice.text).toContain("https://claude.com/claude-code");
  });

  it("says nothing for the minimum, a newer one than tested, or before it's known", async () => {
    for (const v of [CLAUDE_CODE.min, "2.1.357", "3.0.0"]) {
      says(`${v} (Claude Code)`);
      expect(claudeNotice(await readClaudeCode())).toBeNull();
    }
    expect(claudeNotice(null)).toBeNull();
  });
});

describe("refreshClaudeCode", () => {
  it("keeps the version for the assistant", async () => {
    expect(claudeCodeVersion()).toBeNull();
    says("2.1.357 (Claude Code)");
    await refreshClaudeCode();
    expect(claudeCodeVersion()).toBe("2.1.357");
    expect(reloadEnv).not.toHaveBeenCalled();
  });

  it("reads the login shell's PATH again once it was missing", async () => {
    vi.mocked(run).mockRejectedValueOnce(NOT_FOUND);
    await refreshClaudeCode();
    expect(reloadEnv).not.toHaveBeenCalled();
    says("2.1.357 (Claude Code)");
    expect(await refreshClaudeCode()).toEqual({ state: "found", line: "2.1.357 (Claude Code)" });
    expect(reloadEnv).toHaveBeenCalledOnce();
  });

  it("tells one that doesn't run from a missing one", async () => {
    says("", 1, "env: node: No such file or directory\n");
    expect(await readClaudeCode()).toEqual({ state: "failed", error: "env: node: No such file or directory" });
  });
});
