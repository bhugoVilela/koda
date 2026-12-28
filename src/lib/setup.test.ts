import { beforeEach, describe, expect, it, vi } from "vitest";
import { CLAUDE_CODE } from "./claudeCode";
import { GitHubError, myTeams, UNREACHABLE, viewerLogin } from "./github";
import { claudeTrustsStore, makeCodeFolder, run } from "./native";
import { beingSetUp, blocking, runChecks, setupShows, trustCommand, type SetupStep } from "./setup";
import { DEFAULT_SETTINGS } from "./store";

vi.mock("./native", () => ({
  run: vi.fn(),
  makeCodeFolder: vi.fn(async () => undefined),
  claudeTrustsStore: vi.fn(),
  storeDir: vi.fn(async () => "/Users/me/.koda"),
  storeRead: vi.fn(async () => null),
  storeWrite: vi.fn(async () => undefined),
}));
vi.mock("./github", async (original) => ({
  ...(await original<object>()),
  viewerLogin: vi.fn(),
  myTeams: vi.fn(),
}));

/** What each program answers; null when it isn't on the PATH. */
let versions: Record<"gh" | "git" | "claude", string | null>;
let auth: object;

beforeEach(() => {
  versions = {
    gh: "gh version 2.83.2 (2026-12-10)",
    git: "git version 2.50.1 (Apple Git-155)",
    claude: "2.1.354 (Claude Code)",
  };
  auth = { loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" };
  vi.mocked(run).mockImplementation(async (program, args) => {
    const line = versions[program as keyof typeof versions];
    if (!line) throw new Error(`${program} was not found on the login shell's PATH`);
    const stdout = program === "claude" && args[0] === "auth" ? JSON.stringify(auth) : line;
    return { code: 0, stdout, stderr: "" };
  });
  vi.mocked(claudeTrustsStore).mockResolvedValue(true);
  vi.mocked(viewerLogin).mockResolvedValue("mira");
  vi.mocked(myTeams).mockResolvedValue(["acme/web", "acme/design"]);
});

const SETTINGS = { ...DEFAULT_SETTINGS, codeFolder: "~/src" };
const step = async (id: SetupStep["id"], settings = SETTINGS) => (await runChecks(settings)).find((s) => s.id === id)!;

describe("a new install's setup", () => {
  it("starts with follow-ups off and no Code folder", () => {
    expect(DEFAULT_SETTINGS.autoFollowUp).toBe(false);
    expect(DEFAULT_SETTINGS.codeFolder).toBe("");
  });

  it("says what it found when everything is there", async () => {
    const steps = await runChecks(SETTINGS);
    expect(steps.map((s) => [s.id, s.status, s.detail])).toEqual([
      ["github", "ok", "Signed in as @mira, in acme/web and acme/design · gh 2.83.2"],
      ["claude", "ok", "2.1.354, signed in with your subscription (Max)"],
      ["code", "ok", "Looking for clones in ~/src · git 2.50.1"],
      ["trust", "ok", "Koda's folder is trusted. Each repository asks until you trust it too."],
    ]);
    expect(blocking(steps)).toBe(false);
  });

  it("has one thing to do per cause with nothing installed, and trust waiting", async () => {
    versions = { gh: null, git: null, claude: null };
    vi.mocked(claudeTrustsStore).mockResolvedValue(false);
    const steps = await runChecks(DEFAULT_SETTINGS);
    expect(steps.map((s) => s.status)).toEqual(["todo", "todo", "todo", "wait"]);
    expect(steps.map((s) => s.problems.map((p) => p.command ?? p.choose))).toEqual([
      ["brew install gh && gh auth login"],
      ["curl -fsSL https://claude.ai/install.sh | bash"],
      ["xcode-select --install", "folder"],
      [],
    ]);
  });

  it("stays on the screen, once on it, until it's left", () => {
    expect(setupShows({ setup: [], settingUp: true })).toBe(true);
    expect(setupShows({ setup: [], settingUp: false })).toBe(false);
  });

  it("comes back after a restart until it's left, but not for a Koda that was set up", async () => {
    const ready = await runChecks(SETTINGS);
    const blocked = await runChecks(DEFAULT_SETTINGS);
    expect(beingSetUp({ lastPollAt: null }, blocked)).toBe(true);
    expect(beingSetUp({ lastPollAt: "2026-12-26T10:00:00.000Z", settingUp: true }, ready)).toBe(true);
    expect(beingSetUp({ lastPollAt: "2026-12-26T10:00:00.000Z" }, blocked)).toBe(false);
    expect(beingSetUp({ lastPollAt: null }, ready)).toBe(false);
  });
});

describe("the GitHub step", () => {
  it("asks to sign in, but not when GitHub can't be reached", async () => {
    vi.mocked(viewerLogin).mockRejectedValue("No GitHub token. Run `gh auth login` in a terminal.");
    expect((await step("github")).problems[0].command).toBe("gh auth login");
    vi.mocked(viewerLogin).mockRejectedValue(new GitHubError("Couldn't reach GitHub (Load failed)", UNREACHABLE));
    const offline = await step("github");
    expect(offline.status).toBe("todo");
    expect(offline.problems[0].command).toBeUndefined();
  });

  it("doesn't block when it can't list teams", async () => {
    vi.mocked(myTeams).mockRejectedValue(new Error("403"));
    const s = await step("github");
    expect(s.status).toBe("warn");
    expect(s.problems[0].command).toBe("gh auth refresh -s read:org");
  });
});

describe("the Claude Code step", () => {
  it("warns about an older one, with how to update, and doesn't block", async () => {
    versions.claude = "2.1.300 (Claude Code)";
    const s = await step("claude");
    expect(s.status).toBe("warn");
    expect(s.problems[0]).toMatchObject({ command: "claude update", blocks: false });
    expect(s.problems[0].text).toContain(`need ${CLAUDE_CODE.min} or newer`);
  });

  it("blocks when signed out, and only warns with an API key", async () => {
    auth = { loggedIn: false };
    vi.mocked(claudeTrustsStore).mockResolvedValue(false);
    expect((await step("claude")).status).toBe("todo");
    expect((await step("trust")).status).toBe("wait");
    auth = { loggedIn: true, authMethod: "api_key" };
    const s = await step("claude");
    expect(s.status).toBe("warn");
    expect(s.problems[0].text).toContain("Signed in with api_key");
  });
});

describe("the code step", () => {
  it("asks for the Code folder, blocking until it's chosen", async () => {
    expect(await step("code", DEFAULT_SETTINGS)).toMatchObject({ status: "todo", problems: [{ choose: "folder" }] });
    expect((await step("code")).status).toBe("ok");
  });

  it("makes the folder, and says so without blocking when it can't", async () => {
    await step("code");
    expect(makeCodeFolder).toHaveBeenLastCalledWith("~/src");
    vi.mocked(makeCodeFolder).mockRejectedValueOnce("Koda can't use /x as the Code folder: Read-only file system");
    const s = await step("code");
    expect(s).toMatchObject({ status: "warn", problems: [{ choose: "folder" }] });
    expect(s.problems[0].text).toContain("Read-only file system. Choose another folder.");
  });

  it("warns about an old git", async () => {
    versions.git = "git version 2.39.5 (Apple Git-154)";
    const s = await step("code");
    expect(s.status).toBe("warn");
    expect(s.problems.map((p) => p.command)).toEqual(["brew install git"]);
  });
});

it("trusts Koda's folder with a command the shell reads right", async () => {
  vi.mocked(claudeTrustsStore).mockResolvedValue(false);
  expect((await step("trust")).problems[0].command).toBe("cd ~/.koda && claude");
  expect(trustCommand("/Users/me/My Koda")).toBe("cd ~/My\\ Koda && claude");
  expect(trustCommand("/Volumes/x/koda")).toBe("cd /Volumes/x/koda && claude");
});
