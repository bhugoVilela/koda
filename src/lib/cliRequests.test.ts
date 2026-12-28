import { beforeEach, describe, expect, it, vi } from "vitest";

const state = {
  r: { ready: true },
  p: { settings: { plansTab: true }, myPrs: { "Acme/Web#12": {} } as Record<string, object>, prs: {} },
};
vi.mock("./native", () => ({
  kodaReply: vi.fn(),
  onKodaRequest: vi.fn(),
  storeRead: vi.fn(async (path: string) => (path === "stories/abc123/story.json" ? "{}" : null)),
}));
vi.mock("./store", () => ({ getState: () => state, subscribe: vi.fn() }));
vi.mock("./stories", () => ({
  openOutsideStory: vi.fn(async () => undefined),
  startWithMessage: vi.fn(async () => "s-new"),
  storyPath: (id: string, file: string) => `stories/${id}/${file}`,
}));

vi.mock("./github", () => ({
  replyToThread: vi.fn(async () => undefined),
  resolveThread: vi.fn(async () => undefined),
}));
vi.mock("./runActions", () => ({ listActions: vi.fn(), runAsked: vi.fn(async () => "Opened Koda") }));
vi.mock("./views", () => ({ showSubtask: vi.fn(async () => undefined) }));
vi.mock("./polling", () => ({ refreshPr: vi.fn(async () => undefined) }));

const approvals = vi.hoisted(() => ({ take: vi.fn(), check: vi.fn() }));
vi.mock("../assistant/pipe", () => ({ appAssistant: async () => ({ approvals }) }));

import { answerCli } from "./cliRequests";
import { replyToThread, resolveThread } from "./github";
import { refreshPr } from "./polling";
import { runAsked } from "./runActions";
import { openOutsideStory, startWithMessage } from "./stories";
import { showSubtask } from "./views";

describe("requests from the koda CLI", () => {
  beforeEach(() => {
    state.p.settings.plansTab = true;
    vi.mocked(openOutsideStory).mockClear();
    vi.mocked(startWithMessage).mockClear();
  });

  it("opens a plan that exists", async () => {
    expect(await answerCli({ cmd: "open", plan: "abc123" })).toEqual({ ok: true });
    expect(openOutsideStory).toHaveBeenCalledWith("abc123");
  });

  it("shows a subtask, closing the assistant's bar only when the assistant asks", async () => {
    vi.mocked(showSubtask).mockClear();
    const open = { cmd: "open", plan: "abc123", node: "search" };
    expect(await answerCli({ ...open, assistant: false })).toEqual({ ok: true });
    expect(showSubtask).toHaveBeenLastCalledWith("abc123", "search", false);
    expect(await answerCli({ ...open, assistant: true })).toEqual({ ok: true });
    expect(showSubtask).toHaveBeenLastCalledWith("abc123", "search", true);
    expect(openOutsideStory).not.toHaveBeenCalled();
    expect(await answerCli({ ...open, plan: "nope99" })).toMatchObject({ ok: false });
    expect(showSubtask).toHaveBeenCalledTimes(2);
  });

  it("runs an action of the app's, for whoever asked", async () => {
    const run = { cmd: "app", action: "run", id: "open-plan", args: ["Koda"], plan: "abc123", assistant: true };
    expect(await answerCli(run)).toEqual({ ok: true, did: "Opened Koda" });
    expect(runAsked).toHaveBeenCalledWith("open-plan", ["Koda"], { from: "assistant", plan: "abc123" });
  });

  it("says why it can't", async () => {
    expect(await answerCli({ cmd: "open", plan: "nope99" })).toEqual({
      ok: false,
      error: 'Koda has no plan "nope99".',
    });
    expect(await answerCli({ cmd: "open", plan: "../x" })).toMatchObject({ ok: false });
    expect(await answerCli({ cmd: "fly" })).toMatchObject({ ok: false, error: expect.stringMatching(/doesn't know/) });
    state.p.settings.plansTab = false;
    expect(await answerCli({ cmd: "open", plan: "abc123" })).toMatchObject({
      error: expect.stringMatching(/Plans is off/),
    });
    expect(openOutsideStory).not.toHaveBeenCalled();
  });

  it("starts a Claude that isn't running with a message", async () => {
    expect(await answerCli({ cmd: "send", plan: "abc123", session: "s1", node: "x", message: " Hi \n" })).toEqual({
      ok: true,
      session: "s-new",
    });
    expect(startWithMessage).toHaveBeenLastCalledWith("abc123", { session: "s1" }, "Hi");
    await answerCli({ cmd: "send", plan: "abc123", session: null, node: "search", message: "Go" });
    expect(startWithMessage).toHaveBeenLastCalledWith("abc123", { node: "search" }, "Go");
    expect(await answerCli({ cmd: "send", plan: "abc123", session: null, node: null, message: "Go" })).toMatchObject({
      ok: false,
    });
    expect(await answerCli({ cmd: "send", plan: "abc123", node: "search", message: "  " })).toEqual({
      ok: false,
      error: "The message is empty.",
    });
    expect(await answerCli({ cmd: "send", plan: "nope99", node: "search", message: "Go" })).toMatchObject({
      ok: false,
    });
    expect(startWithMessage).toHaveBeenCalledTimes(2);
  });

  describe("PRs on GitHub", () => {
    const reply = { cmd: "pr-reply", repo: "acme/web", number: 12, thread: "PRRT_1", body: " Fixed in abc. " };
    beforeEach(() => {
      vi.mocked(replyToThread).mockReset().mockResolvedValue(undefined);
      vi.mocked(resolveThread).mockReset().mockResolvedValue(undefined);
      vi.mocked(refreshPr).mockClear();
    });

    it("replies, and resolves only when asked", async () => {
      expect(await answerCli({ ...reply, resolve: false })).toEqual({ ok: true });
      expect(replyToThread).toHaveBeenCalledWith("PRRT_1", "Fixed in abc.");
      expect(resolveThread).not.toHaveBeenCalled();
      expect(await answerCli({ ...reply, resolve: true })).toEqual({ ok: true });
      expect(resolveThread).toHaveBeenCalledWith("PRRT_1");
    });

    it("gives GitHub's error back, and doesn't resolve a thread it couldn't reply in", async () => {
      vi.mocked(replyToThread).mockRejectedValueOnce(new Error("Could not resolve to a node"));
      expect(await answerCli({ ...reply, resolve: true })).toEqual({
        ok: false,
        error: "GitHub didn't take the reply on Acme/Web#12: Could not resolve to a node",
      });
      expect(resolveThread).not.toHaveBeenCalled();
      vi.mocked(resolveThread).mockRejectedValueOnce(new Error("Forbidden"));
      expect(await answerCli({ ...reply, resolve: true })).toMatchObject({
        ok: false,
        error: expect.stringMatching(/^Replied on .*didn't resolve the thread: Forbidden/),
      });
    });

    it("checks what it's given", async () => {
      expect(await answerCli({ ...reply, body: " " })).toMatchObject({ ok: false });
      expect(await answerCli({ ...reply, thread: "" })).toMatchObject({ ok: false });
      expect(await answerCli({ ...reply, number: "12" })).toMatchObject({ ok: false });
      expect(await answerCli({ ...reply, repo: "acme" })).toMatchObject({ ok: false });
      expect(replyToThread).not.toHaveBeenCalled();
    });

    it("refreshes a PR Koda shows", async () => {
      expect(await answerCli({ cmd: "pr-refresh", repo: "acme/web", number: 12 })).toEqual({ ok: true });
      expect(refreshPr).toHaveBeenCalledWith("Acme/Web#12");
      expect(await answerCli({ cmd: "pr-refresh", repo: "acme/web", number: 13 })).toMatchObject({
        ok: false,
        error: expect.stringMatching(/isn't showing acme\/web#13/),
      });
    });
  });
});

describe("koda approval", () => {
  const given = { id: "a1", plan: "abc123", planTitle: "X", words: "Push it.", at: 0, attachments: 0 };

  it("gives the words only when the user allowed them, and confirms only what's on record", async () => {
    approvals.take.mockReturnValueOnce(null);
    expect(await answerCli({ cmd: "approval", action: "take", plan: "abc123" })).toMatchObject({ ok: false });
    approvals.check.mockReturnValueOnce(null);
    expect(await answerCli({ cmd: "approval", action: "check", plan: "abc123", id: "zz" })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/ask the user/),
    });
    approvals.check.mockReturnValueOnce(given);
    // Words in the request count for nothing.
    expect(
      await answerCli({ cmd: "approval", action: "check", plan: "abc123", id: "a1", words: "Delete it all." }),
    ).toEqual({ ok: true, approval: { id: "a1", words: "Push it.", at: "1970-01-01T00:00:00.000Z" } });
    expect(approvals.check).toHaveBeenLastCalledWith("abc123", "a1", expect.any(Number));
  });
});
