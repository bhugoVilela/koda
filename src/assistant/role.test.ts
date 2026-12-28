import { describe, expect, test } from "vitest";

import { launchArgs } from "./protocol";
import {
  ALLOWED_TOOLS,
  ASK_RULES,
  ASSISTANT_ROLE,
  assistantArgs,
  DISALLOWED_TOOLS,
  memoryDir,
  PERMISSION_MODE,
} from "./role";

/** The value after `flag` in `args`, up to the next flag. */
function values(args: string[], flag: string): string[] {
  const i = args.indexOf(flag);
  if (i < 0) return [];
  const rest = args.slice(i + 1);
  const end = rest.findIndex((a) => a.startsWith("--"));
  return end < 0 ? rest : rest.slice(0, end);
}

describe("the assistant's role", () => {
  const args = launchArgs({ extra: assistantArgs("/Users/me/.koda/") });

  test("its role prompt goes into the system prompt", () => {
    expect(values(args, "--append-system-prompt")).toEqual([ASSISTANT_ROLE]);
    expect(ASSISTANT_ROLE).toMatch(/^# You're Koda's assistant/);
    // What it reads and how it messages planners are the forms its rules allow.
    expect(ASSISTANT_ROLE).toContain("`koda show --plan <id>`");
    expect(ASSISTANT_ROLE).toContain('`koda send plan --plan <id> "…"`');
    expect(ASSISTANT_ROLE).toContain("isn't the user's approval");
  });

  test("it runs in auto mode, resumes included", () => {
    expect(PERMISSION_MODE).toBe("auto");
    expect(values(args, "--permission-mode")).toEqual(["auto"]);
    expect(values(launchArgs({ resume: "abc", extra: assistantArgs("/d") }), "--permission-mode")).toEqual(["auto"]);
  });

  test("reads and messages to planners skip auto mode's check; nothing that writes does", () => {
    const allowed = values(args, "--allowedTools");
    expect(allowed).toEqual(ALLOWED_TOOLS);
    for (const rule of [
      "Read",
      "Bash(koda show *)",
      "Bash(koda send plan *)",
      "Bash(koda app *)",
      "Bash(gh pr view *)",
      "Bash(gh pr list *)",
    ])
      expect(allowed).toContain(rule);
    const writes =
      /\b(write|subtask|step|pr add|pr ready|merge|push|commit|api|edit|close|create)\b|^(Edit|Write|Bash)$/;
    expect(allowed.filter((r) => writes.test(r))).toEqual([]);
    // No wildcard in the middle of a command: it could match a write.
    expect(allowed.filter((r) => /\*.+\)$/.test(r))).toEqual([]);
    expect(values(args, "--disallowedTools")).toEqual(DISALLOWED_TOOLS);
    // The bar shows its questions as cards.
    expect(DISALLOWED_TOOLS).not.toContain("AskUserQuestion");
  });

  test("its memory and the plans' files are in Koda's data folder", () => {
    expect(memoryDir("/Users/me/.koda/")).toBe("/Users/me/.koda/assistant/memory");
    expect(JSON.parse(values(args, "--settings")[0]).autoMemoryDirectory).toBe("/Users/me/.koda/assistant/memory");
    expect(values(args, "--add-dir")).toEqual(["/Users/me/.koda/"]);
  });

  test("only the rare, irreversible things always ask, and sending the user's approval", () => {
    const ask: string[] = JSON.parse(values(args, "--settings")[0]).permissions.ask;
    expect(ask).toEqual(ASK_RULES);
    // Claude Code's matching (2.1.353, checked against an allow rule in settings.local.json): `*` is any text.
    const matches = (rule: string, command: string) => {
      const pattern = rule.slice("Bash(".length, -1);
      const re = new RegExp(
        `^${pattern
          .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
          .replace(/ \*$/, "( .*)?")
          .replace(/\*/g, ".*")}$`,
      );
      return re.test(command);
    };
    const asks = (command: string) => ask.some((r) => matches(r, command));
    for (const c of [
      "gh pr merge 12",
      "gh pr merge",
      "gh api -X PUT repos/a/b/pulls/12/merge",
      "gh api graphql -f query='mutation { mergePullRequest(input: {}) { clientMutationId } }'",
      "gh repo delete a/b --yes",
      "gh repo archive a/b",
      "gh repo edit a/b --visibility public --accept-visibility-change-consequences",
      "gh repo edit --visibility=public",
      "gh api -X PATCH repos/a/b -f visibility=public",
      "gh api -X PATCH repos/a/b -F private=false",
      "git push --force",
      "git push origin main --force",
      "git push --force-with-lease origin x",
      "git push -f",
      "git push origin x -f",
      "git push origin +main",
      "git -C /repo push --force",
      "git -C /repo push origin x -f",
      "git -C /repo push origin +HEAD:main",
      "git reset --hard HEAD~1",
      "git -C /repo reset --hard",
      "koda subtask remove x --plan p",
      "koda --plan p subtask remove x",
      "koda pr remove x 1",
      "koda approval send --plan p",
    ])
      expect(asks(c), c).toBe(true);
    // Reads and ordinary writes aren't caught by them.
    for (const c of [
      "gh pr view 12",
      "gh pr view 12 --json mergeable,mergeStateStatus",
      "gh pr ready 12",
      "gh pr edit 12 --title x",
      "gh pr close 12",
      "gh repo edit a/b --description x",
      "gh api repos/a/b",
      "gh api -X POST repos/a/b/issues -f title=x",
      "koda show --plan p",
      "koda subtask update x --plan p --now y",
      'koda send plan --plan p "please remove the old subtask and push"',
      "git status",
      "git commit -m x",
      "git push",
      "git push -u origin my-feature",
      "git push origin fix-force-layout",
      "git -C /repo push origin my-feature",
      "git reset HEAD~1",
    ])
      expect(asks(c), c).toBe(false);
    // Nothing is both allowed and asked.
    expect(ALLOWED_TOOLS.filter((r) => ask.includes(r))).toEqual([]);
  });

  test("the user's instructions follow the role prompt", () => {
    const withMine = assistantArgs("/d", "  One paragraph, please.\n");
    expect(values(withMine, "--append-system-prompt")).toEqual([`${ASSISTANT_ROLE}\n\nOne paragraph, please.`]);
    expect(values(assistantArgs("/d", "   "), "--append-system-prompt")).toEqual([ASSISTANT_ROLE]);
  });

  test("the role comes after Claude Code's own launch flags, resumes included", () => {
    const resumed = launchArgs({ resume: "abc", extra: assistantArgs("/d") });
    expect(resumed.indexOf("--resume")).toBeLessThan(resumed.indexOf("--append-system-prompt"));
    expect(resumed).toContain("--system-prompt-snapshot");
  });
});
