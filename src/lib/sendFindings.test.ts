import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Finding, PrSnapshot } from "./types";

vi.mock("./native", () => ({
  storeRead: vi.fn(async () => null),
  storeWrite: vi.fn(async () => undefined),
  storeDir: vi.fn(async () => "/data"),
  pathExists: vi.fn(async () => true),
  run: vi.fn(async () => ({ code: 0, stdout: "", stderr: "" })),
  runOk: vi.fn(async () => undefined),
  terminalStartClaude: vi.fn(async () => undefined),
}));
vi.mock("./views", () => ({
  sendToTaskClaude: vi.fn(async () => true),
  launchClaude: vi.fn(async (start: (tab: string) => Promise<void>) => start("tab1")),
  goToTaskClaude: vi.fn(),
  showTerminalTabIn: vi.fn(),
}));
vi.mock("./repos", () => ({
  ensureClone: vi.fn(async () => ({ path: "/code/web", remote: "origin" })),
  reviewWorktree: vi.fn(async (name: string) => `/home/me/.koda/worktrees/${name}`),
  expandHome: vi.fn(async (p: string) => p.replace("~", "/home/me")),
  stackWorktreeName: (pr: PrSnapshot) => `${pr.owner}-${pr.repo}-stack-${pr.number}`,
}));

(globalThis as unknown as { window: unknown }).window = globalThis;

const native = await import("./native");
const views = await import("./views");
const { sendFindings } = await import("./address");
const { getState, setPersisted } = await import("./store");

const pr = {
  key: "acme/web#7",
  owner: "acme",
  repo: "web",
  number: 7,
  title: "PR 7",
  url: "https://github.com/acme/web/pull/7",
  headRef: "feat/x",
  baseRef: "main",
} as PrSnapshot;
const finding = (id: string): Finding => ({
  id,
  severity: "medium",
  title: `Finding ${id}`,
  file: "a.ts",
  line: 1,
  explanation: "",
  suggestion: null,
  comment: `comment ${id}`,
  status: "new",
});
const owner = { story: "s1", plan: "Plan", node: "n1", title: "Subtask" };

beforeEach(() => {
  vi.clearAllMocks();
  setPersisted((s) => ({
    ...s,
    myPrs: { [pr.key]: pr },
    drafts: {
      [pr.key]: {
        F1: { checked: true, text: "one" },
        F2: { checked: true, text: "two" },
        F3: { checked: false, text: "three" },
      },
    },
    sentToClaude: {},
  }));
});

describe("sendFindings", () => {
  it("sends the subtask's Claude one line pointing at the findings, and marks them sent", async () => {
    const ok = await sendFindings({
      pr,
      sha: "abc1234",
      prompt: "Address these.",
      findings: [
        { finding: finding("F1"), text: "one" },
        { finding: finding("F2"), text: "two" },
      ],
      owner,
    });
    expect(ok).toBe(true);
    const [name, message] = vi.mocked(native.storeWrite).mock.calls[0];
    expect(name).toMatch(/^address\/acme-web-7\/findings\/.+\.md$/);
    expect(message).toContain("### 1. Finding F1");
    expect(message).toContain("### 2. Finding F2");
    expect(message).not.toContain("F3");
    expect(views.sendToTaskClaude).toHaveBeenCalledWith(
      "s1",
      "n1",
      `Address these. The findings from my review of #7 "PR 7" are in /data/${name}.`,
      "Send to Claude",
    );
    expect(native.terminalStartClaude).not.toHaveBeenCalled();
    const { sentToClaude, drafts } = getState().p;
    expect(sentToClaude[pr.key]).toEqual(["F1", "F2"]);
    expect(drafts[pr.key]).toMatchObject({ F1: { checked: false, text: "one" }, F3: { checked: false } });
  });

  it("without an owning subtask, opens Claude Code in the stack's worktree with the whole message", async () => {
    const ok = await sendFindings({
      pr,
      sha: "abc1234",
      prompt: "Address these.",
      findings: [{ finding: finding("F1"), text: "one" }],
      owner: null,
    });
    expect(ok).toBe(true);
    const [name] = vi.mocked(native.storeWrite).mock.calls[0];
    expect(native.terminalStartClaude).toHaveBeenCalledWith("/home/me/.koda/worktrees/acme-web-stack-7", name, "tab1");
    expect(views.sendToTaskClaude).not.toHaveBeenCalled();
    expect(getState().p.sentToClaude[pr.key]).toEqual(["F1"]);
  });

  it("leaves them unsent when the Claude couldn't take them", async () => {
    vi.mocked(views.sendToTaskClaude).mockResolvedValueOnce(false);
    const ok = await sendFindings({
      pr,
      sha: "abc1234",
      prompt: "",
      findings: [{ finding: finding("F1"), text: "one" }],
      owner,
    });
    expect(ok).toBe(false);
    expect(getState().p.sentToClaude[pr.key]).toBeUndefined();
    expect(getState().p.drafts[pr.key].F1.checked).toBe(true);
  });
});
