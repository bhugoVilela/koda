import { CLAUDE_CODE, olderThan, readClaudeCode, versionIn, type ClaudeCode } from "./claudeCode";
import { GitHubError, myTeams, UNREACHABLE, viewerLogin } from "./github";
import { claudeTrustsStore, makeCodeFolder, run, storeDir } from "./native";
import { shellEscape } from "./text";
import type { Settings } from "./types";

/** Something in the way of a step, and what to do about it. */
export interface Problem {
  /** What's wrong. `code` is in backticks, and addresses are links. */
  text: string;
  /** Koda can't start without it. The rest is worth doing, but doesn't block. */
  blocks: boolean;
  /** The command that fixes it, to copy or run in Koda's terminal. */
  command?: string;
  /** Another way to fix it. */
  otherwise?: string;
  /** What to choose instead of running a command. */
  choose?: "folder";
}

export interface SetupStep {
  id: "github" | "claude" | "code" | "trust";
  title: string;
  why: string;
  /** `todo` blocks the app; `warn` doesn't; `wait` needs another step first. */
  status: "ok" | "todo" | "warn" | "wait";
  /** Said when it's ok (what Koda found), or while it waits. */
  detail: string;
  problems: Problem[];
}

/** Whether something required is missing. */
export const blocking = (steps: SetupStep[] | null) => !!steps?.some((s) => s.status === "todo");

/**
 * Whether the setup screen stands in for the Board and My PRs: something required is missing, or it was on
 * a new install and "Koda is ready" hasn't been left yet.
 */
export const setupShows = (r: { setup: SetupStep[] | null; settingUp: boolean }) => blocking(r.setup) || r.settingUp;

/**
 * Is this a new install that hasn't left the setup screen? One that has polled is set up: when it's blocked (offline,
 * signed out), the Board comes back by itself. A new one polls once it's ready, before it's left the screen.
 */
export const beingSetUp = (p: { lastPollAt: string | null; settingUp?: boolean }, steps: SetupStep[]) =>
  !!p.settingUp || (!p.lastPollAt && blocking(steps));

const firstLine = (s: string) => s.trim().split("\n")[0] ?? "";
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const list = (names: string[]) =>
  names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

function step(
  id: SetupStep["id"],
  title: string,
  why: string,
  { problems = [], detail }: { problems?: Problem[]; detail: string },
): SetupStep {
  const status = problems.some((p) => p.blocks) ? "todo" : problems.length ? "warn" : "ok";
  return { id, title, why, status, detail, problems };
}

/** `gh`'s or `git`'s version, or why it can't be read. */
async function version(program: "gh" | "git"): Promise<{ found: string } | { error: string }> {
  try {
    const out = await run(program, ["--version"]);
    if (out.code !== 0) return { error: firstLine(out.stderr || out.stdout) || `exit ${out.code}` };
    const line = firstLine(out.stdout);
    return { found: /\d+(\.\d+)+/.exec(line)?.[0] ?? line };
  } catch (e) {
    return { error: message(e) };
  }
}

/** Not on the login shell's PATH (proc.rs says so), rather than there and failing. */
const notFound = (error: string) => error.includes("was not found on the login shell's PATH");

async function github(): Promise<SetupStep> {
  const make = (rest: { problems?: Problem[]; detail: string }) =>
    step(
      "github",
      "GitHub",
      "Where your PRs come from. Koda uses the gh command, signed in as you; nothing is posted until you click.",
      rest,
    );
  const gh = await version("gh");
  if ("error" in gh) {
    const text = notFound(gh.error)
      ? "The `gh` command isn't installed. This installs it and signs you in."
      : `The \`gh\` command doesn't run: ${gh.error}`;
    return make({
      detail: "",
      problems: [
        {
          text,
          blocks: true,
          command: "brew install gh && gh auth login",
          otherwise: "No Homebrew? Get gh from https://cli.github.com.",
        },
      ],
    });
  }
  let me: string;
  try {
    me = await viewerLogin();
  } catch (e) {
    // Signing in again wouldn't help.
    if (e instanceof GitHubError && e.status === UNREACHABLE)
      return make({ detail: "", problems: [{ text: message(e), blocks: true }] });
    const text = message(e).startsWith("No GitHub token")
      ? "gh is installed but isn't signed in."
      : `Koda couldn't sign in to GitHub: ${message(e)}`;
    return make({
      detail: "",
      problems: [
        { text, blocks: true, command: "gh auth login", otherwise: "Or set GITHUB_TOKEN in your shell profile." },
      ],
    });
  }
  // Team review requests show only if GitHub lists my teams; without them, the Board still has direct requests.
  try {
    const teams = await myTeams();
    const shown = teams.length > 3 ? [...teams.slice(0, 3), `${teams.length - 3} more`] : teams;
    const where = teams.length ? `, in ${list(shown)}` : ". You're in no GitHub teams";
    return make({ detail: `Signed in as @${me}${where} · gh ${gh.found}` });
  } catch (e) {
    return make({
      detail: "",
      problems: [
        {
          text: `Signed in as @${me}, but Koda couldn't list your teams (${message(e)}). PRs that ask a team you're in don't show; those that ask you by name do.`,
          blocks: false,
          command: "gh auth refresh -s read:org",
          otherwise: "If you use GITHUB_TOKEN, give it the read:org scope instead.",
        },
      ],
    });
  }
}

/** Claude Code's sign-in: a problem, or the plan it's on. */
async function claudeSignIn(): Promise<{ problem: Problem } | { plan: string }> {
  const command = "claude auth login";
  try {
    const out = await run("claude", ["auth", "status"]);
    const status = JSON.parse(out.stdout);
    if (!status.loggedIn)
      return {
        problem: { text: "It's installed. Sign in with your Claude subscription.", blocks: true, command },
      };
    const plan = status.subscriptionType
      ? ` (${String(status.subscriptionType).replace(/^\w/, (c) => c.toUpperCase())})`
      : "";
    if (status.authMethod === "claude.ai") return { plan };
    return {
      problem: {
        text: `Signed in with ${status.authMethod}${plan}, so reviews are billed to that account, not a Claude subscription. To use a subscription, sign in with it.`,
        blocks: false,
        command,
      },
    };
  } catch (e) {
    return { problem: { text: `Couldn't read its sign-in: ${message(e)}`, blocks: true, command } };
  }
}

/** An old one only warns: what still works on it keeps working. */
async function claudeCode(c: ClaudeCode): Promise<SetupStep> {
  const make = (rest: { problems?: Problem[]; detail: string }) =>
    step("claude", "Claude Code", "Runs reviews, plans and the assistant, on your own Claude subscription.", rest);
  if (c.state !== "found") {
    const text = c.state === "missing" ? "It isn't installed." : `It's installed but doesn't run: ${c.error}`;
    return make({
      detail: "",
      problems: [
        {
          text,
          blocks: true,
          command: "curl -fsSL https://claude.ai/install.sh | bash",
          otherwise:
            "Installed already? Its folder, often `~/.local/bin`, has to be on your login shell's PATH. More at https://claude.com/claude-code.",
        },
      ],
    });
  }
  const have = versionIn(c.line) ?? c.line;
  const signIn = await claudeSignIn();
  const problems = "problem" in signIn ? [signIn.problem] : [];
  if (olderThan(c.line, CLAUDE_CODE.min))
    problems.push({
      text: `You have ${have}. Reviews work; plans and the assistant need ${CLAUDE_CODE.min} or newer.`,
      blocks: false,
      command: "claude update",
    });
  return make({
    problems,
    detail: "plan" in signIn ? `${have}, signed in with your subscription${signIn.plan}` : have,
  });
}

/** What the folder field starts with when no folder of clones was found. */
export const SUGGESTED_CODE_FOLDER = "~/code";

/** Where clones live isn't assumed: a new install asks. A folder that doesn't exist yet is made. */
async function codeFolderProblem({ codeFolder }: Settings): Promise<Problem[]> {
  if (!codeFolder) return [{ text: "Where do your clones live?", blocks: true, choose: "folder" }];
  try {
    await makeCodeFolder(codeFolder);
    return [];
  } catch (e) {
    return [{ text: `${message(e)}. Choose another folder.`, blocks: false, choose: "folder" }];
  }
}

/** git merge-tree --merge-base (the re-approval check) needs git 2.40. */
function oldGit(v: string) {
  const [major, minor] = v.split(".").map(Number);
  return major < 2 || (major === 2 && minor < 40);
}

async function code(settings: Settings): Promise<SetupStep> {
  const [git, folder] = await Promise.all([version("git"), codeFolderProblem(settings)]);
  const problems: Problem[] = [];
  if ("error" in git)
    problems.push({
      text: notFound(git.error)
        ? "git isn't installed. This opens Apple's installer, which has it."
        : `git doesn't run: ${git.error}`,
      blocks: true,
      command: "xcode-select --install",
    });
  problems.push(...folder);
  if ("found" in git && oldGit(git.found))
    problems.push({
      text: `You have git ${git.found}. Checking that nothing changed since your approval needs 2.40 or newer.`,
      blocks: false,
      command: "brew install git",
    });
  return step(
    "code",
    "Your code",
    "Koda finds a PR's repository here, and clones the ones you don't have. It reviews in its own copies, so your clones are left alone.",
    {
      problems,
      detail: `Looking for clones in ${settings.codeFolder} · git ${"found" in git ? git.found : "missing"}`,
    },
  );
}

/** `cd` to Koda's data folder and start Claude Code there, which asks whether to trust it. */
export function trustCommand(dir: string) {
  const home = /^\/Users\/[^/]+(?=\/)/.exec(dir)?.[0];
  return `cd ${home ? `~${shellEscape(dir.slice(home.length))}` : shellEscape(dir)} && claude`;
}

/**
 * Claude Code asks, in each new conversation, before using a folder Koda adds that it hasn't been told to
 * trust. Trusting Koda's data folder covers what's its own (repos' knowledge, other plans); trust is per git
 * repository, so each repository Claudes work in needs it too. That isn't checked: the words here say it.
 */
async function claudeTrust(claude: SetupStep): Promise<SetupStep> {
  const make = (rest: { problems?: Problem[]; detail: string }) =>
    step(
      "trust",
      "Trust Koda's folder",
      "Otherwise every new Claude asks before it reads Koda's folder. Each repository they work in asks too, until you trust it the same way.",
      rest,
    );
  try {
    if (await claudeTrustsStore())
      return make({ detail: "Koda's folder is trusted. Each repository asks until you trust it too." });
    if (claude.status === "todo") return { ...make({ detail: "After Claude Code." }), status: "wait" };
    return make({
      detail: "",
      problems: [
        {
          text: "Choose Yes when Claude Code asks, then type `/exit`.",
          blocks: false,
          command: trustCommand(await storeDir()),
        },
      ],
    });
  } catch (e) {
    return make({
      detail: "",
      problems: [{ text: `Couldn't read Claude Code's settings: ${message(e)}`, blocks: false }],
    });
  }
}

/** Everything the app needs on this machine, in the order to fix it. `reading` is Claude Code's version, being read. */
export async function runChecks(settings: Settings, reading = readClaudeCode()): Promise<SetupStep[]> {
  const claude = reading.then(claudeCode);
  return Promise.all([github(), claude, code(settings), claude.then(claudeTrust)]);
}
