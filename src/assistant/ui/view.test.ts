import { describe, expect, test } from "vitest";

import type { FileDiff } from "../../lib/diff";
import permissionAllowed from "../fixtures/permission-allowed.jsonl?raw";
import toolCall from "../fixtures/tool-call.jsonl?raw";
import type { Conversation, Item, PermissionItem, ToolItem } from "../model";
import { emptyConversation } from "../model";
import { replay } from "../testing";
import { rehypeStreaming } from "./Reply";
import {
  clipOutput,
  commandHead,
  exchanges,
  hasNews,
  permissionTitle,
  quietLine,
  rowChanges,
  rowLabel,
  rowState,
  shortPath,
  tokens,
  toolLabel,
  type Block,
} from "./view";

const tool = (id: string, name: string, input: Record<string, unknown>, over: Partial<ToolItem> = {}): ToolItem => ({
  kind: "tool",
  id,
  name,
  input,
  state: "done",
  ...over,
});
const user = (id: string, text = "hi"): Item => ({ kind: "user", id, text });
const text = (id: string, t = "ok"): Item => ({ kind: "text", id, text: t, streaming: false });
const kinds = (blocks: Block[]) => blocks.map((b) => (b.kind === "tools" ? `tools×${b.tools.length}` : b.kind));

describe("exchanges", () => {
  test("start at each message, with its reply, tools and prompts", () => {
    const ex = exchanges([
      user("u1"),
      text("t1"),
      user("u2"),
      tool("a", "Bash", { command: "gh pr view 1" }),
      text("t2"),
    ]);
    expect(ex.map((e) => e.id)).toEqual(["u1", "u2"]);
    expect(kinds(ex[1].blocks)).toEqual(["user", "tools×1", "text"]);
  });

  test("group consecutive calls of the same command, not different ones", () => {
    const ex = exchanges([
      user("u"),
      tool("a", "Bash", { command: "gh pr view 1 --json x" }),
      tool("b", "Bash", { command: "gh pr view 2" }),
      tool("c", "Bash", { command: "gh pr ready 2" }),
      tool("d", "Read", { file_path: "/a/b/c.ts" }),
      tool("e", "Read", { file_path: "/a/b/d.ts" }),
    ]);
    expect(kinds(ex[0].blocks)).toEqual(["user", "tools×2", "tools×1", "tools×2"]);
    const [, views, , reads] = ex[0].blocks as Extract<Block, { kind: "tools" }>[];
    expect(rowLabel(views.tools)).toEqual([{ code: "gh pr view" }, { text: " ×2" }]);
    expect(rowLabel(reads.tools)).toEqual([{ text: "Read 2 files" }]);
  });

  test("a permission prompt between two calls keeps them apart", () => {
    const prompt: PermissionItem = {
      kind: "permission",
      id: "p",
      toolUseId: "b",
      toolName: "Bash",
      input: {},
      state: "allowed",
    };
    const ex = exchanges([
      user("u"),
      tool("a", "Bash", { command: "gh pr ready 1" }),
      prompt,
      tool("b", "Bash", { command: "gh pr ready 2" }),
    ]);
    expect(kinds(ex[0].blocks)).toEqual(["user", "tools×1", "permission", "tools×1"]);
  });

  test("a recorded conversation: the message, its tool row and the reply", () => {
    const ex = exchanges(replay(toolCall).conversation.items);
    expect(ex).toHaveLength(1);
    expect(kinds(ex[0].blocks).filter((k) => k !== "text")).toEqual(["user", "tools×1"]);
  });

  test("a recorded permission prompt has a title from Claude Code's description", () => {
    const prompt = replay(permissionAllowed).conversation.items.find((i) => i.kind === "permission");
    expect(prompt && permissionTitle(prompt as PermissionItem)).toMatch(/\?$/);
  });
});

describe("labels", () => {
  test("a command's head is its plain first words", () => {
    expect(commandHead("gh pr view 4812 -R acme/backend")).toBe("gh pr view");
    expect(commandHead("koda show --plan x")).toBe("koda show");
    expect(commandHead("./run.sh a")).toBe("./run.sh");
  });

  test("tools say what they touch", () => {
    expect(toolLabel(tool("a", "Read", { file_path: "/Users/x/code/app/src/main.ts" }))).toEqual([
      { text: "Read " },
      { code: "…/src/main.ts" },
    ]);
    expect(toolLabel(tool("a", "mcp__github__get_pr", {}))).toEqual([{ text: "github · " }, { code: "get_pr" }]);
    expect(shortPath("a/b")).toBe("a/b");
  });

  test("edits name their files, and add up what they changed", () => {
    const edit = (id: string, path: string, additions?: number) =>
      tool(id, "Edit", { file_path: path }, additions === undefined ? {} : { change: change(path, additions) });
    const change = (path: string, additions: number): FileDiff => ({
      path,
      oldPath: null,
      status: "modified",
      binary: false,
      hunks: [],
      additions,
      deletions: 1,
    });
    const same = [edit("a", "/x/y/z.ts", 2), edit("b", "/x/y/z.ts", 3)];
    expect(rowLabel(same)).toEqual([{ text: "Edit " }, { code: "…/y/z.ts" }, { text: " ×2" }]);
    expect(rowChanges(same)).toEqual({ additions: 5, deletions: 2 });
    expect(rowLabel([...same, edit("c", "/x/y/w.ts")])).toEqual([{ text: "Edit 2 files" }]);
    expect(rowChanges([edit("c", "/x/y/w.ts")])).toBeNull();
    expect(
      toolLabel(tool("d", "Write", { file_path: "/n.md" }, { change: { ...change("/n.md", 1), status: "added" } })),
    ).toEqual([{ text: "Create " }, { code: "/n.md" }]);
  });

  test("a row runs while any of its calls runs, and shows the worst ending", () => {
    expect(rowState([tool("a", "Bash", {}), tool("b", "Bash", {}, { state: "running" })])).toBe("running");
    expect(rowState([tool("a", "Bash", {}), tool("b", "Bash", {}, { state: "failed" })])).toBe("failed");
    expect(rowState([tool("a", "Bash", {})])).toBe("done");
  });

  test("long output is cut", () => {
    const long = Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n");
    expect(clipOutput(long)).toMatch(/… 60 more lines$/);
    expect(clipOutput("short")).toBe("short");
  });
});

describe("streaming markdown", () => {
  test("words become spans, and the caret goes in the last block", () => {
    type Node = { type: string; tagName?: string; value?: string; children?: Node[] };
    const tree: Node = {
      type: "root",
      children: [
        { type: "element", tagName: "p", children: [{ type: "text", value: "Hello there " }] },
        {
          type: "element",
          tagName: "ul",
          children: [{ type: "element", tagName: "li", children: [{ type: "text", value: "one" }] }],
        },
      ],
    };
    rehypeStreaming(true)()(tree);
    const p = tree.children![0];
    expect(p.children!.map((c) => c.children![0].value)).toEqual(["Hello ", "there "]);
    const li = tree.children![1].children![0];
    expect(li.children!.map((c) => c.tagName)).toEqual(["span", "i"]);
  });
});

describe("news for the mascot's dot", () => {
  const c = (status: Conversation["status"], items: Conversation["items"] = []): Conversation => ({
    ...emptyConversation("s"),
    status,
    items,
  });
  const mine = { kind: "user" as const, id: "u1", text: "hi" };
  const theirs = { ...mine, id: "u2", from: { who: "the plan's Claude", plan: "k1", planTitle: "Koda" } };

  test("a turn ending, or a plan's message arriving", () => {
    expect(hasNews(c("working"), c("idle"))).toBe(true);
    expect(hasNews(c("working"), c("off"))).toBe(true);
    expect(hasNews(c("idle"), c("working", [theirs]))).toBe(true);
  });

  test("not the user's own message, a turn going on, or Claude starting and stopping", () => {
    expect(hasNews(c("idle"), c("working", [mine]))).toBe(false);
    expect(hasNews(c("working", [theirs]), c("working", [theirs]))).toBe(false);
    expect(hasNews(c("off"), c("idle"))).toBe(false);
    expect(hasNews(c("idle"), c("off"))).toBe(false);
  });
});

describe("commands in the thread", () => {
  test("a command the user ran starts an exchange; a model switch doesn't", () => {
    const ex = exchanges([
      { kind: "user", id: "u1", text: "hi" },
      { kind: "text", id: "t1", text: "hello", streaming: false },
      { kind: "command", id: "c1", name: "model", args: "sonnet", state: "done" },
      { kind: "command", id: "c2", name: "context", args: "", state: "done", output: "…" },
    ]);
    expect(ex.map((e) => e.blocks.map((b) => b.id))).toEqual([["u1", "t1", "c1"], ["c2"]]);
  });

  test("the quiet line says when Claude Code compacts on its own, and hides while a command shows its spinner", () => {
    const base = { ...emptyConversation(), status: "working" as const };
    expect(quietLine({ ...base, turn: { startedAt: 0, activity: "compacting" } })).toBe("Compacting the conversation…");
    expect(quietLine({ ...base, turn: { startedAt: 0, activity: "requesting" } })).toBe("Thinking…");
    expect(
      quietLine({
        ...base,
        turn: { startedAt: 0, activity: "compacting" },
        items: [{ kind: "command", id: "c", name: "compact", args: "", state: "running" }],
      }),
    ).toBeNull();
  });

  test("tokens, short", () => {
    expect([tokens(812), tokens(47305), tokens(1_000_000)]).toEqual(["812", "47k", "1M"]);
  });
});
