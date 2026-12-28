import { describe, expect, test } from "vitest";

import type { FileDiff } from "../lib/diff";
import { firstLines, patchChange, previewEdit, textChange } from "./changes";
import edits from "./fixtures/edits.jsonl?raw";
import editsTranscript from "./fixtures/edits.transcript.jsonl?raw";
import type { Conversation, PermissionItem, ProposedEdit, ToolItem } from "./model";
import { fromTranscript } from "./protocol";
import { replay, shape } from "./testing";

/** A change's lines as `<line> <sign><text>`, hunks apart by their header. */
const lines = (c: FileDiff) =>
  c.hunks.flatMap((h) => [
    ...(h.header ? [h.header] : []),
    ...h.lines.map((l) => `${l.new ?? l.old ?? "?"} ${{ add: "+", del: "-", ctx: " " }[l.type]}${l.text}`),
  ]);
const replace = (old: string, now: string, all = false): ProposedEdit => ({
  kind: "replace",
  path: "/a.txt",
  edits: [{ old, new: now, all }],
});

describe("recorded file edits", () => {
  const editTools = (c: Conversation) =>
    c.items.filter((i): i is ToolItem => i.kind === "tool" && /Edit|Write/.test(i.name));

  test("each says what it changed, a refused one nothing", () => {
    const c = replay(edits).conversation;
    expect(shape(c).filter((s) => /Edit|Write/.test(s) && s.startsWith("tool"))).toEqual([
      "tool Edit done",
      "tool Write done",
      "tool Write done",
      "tool NotebookEdit done",
      "tool Edit denied",
    ]);
    const changes = editTools(c).map((t) => t.change);
    expect(changes.map((x) => x && [x.path, x.status])).toEqual([
      ["/koda/assistant/a.txt", "modified"],
      ["/koda/assistant/b.txt", "modified"],
      ["/koda/assistant/c.txt", "added"],
      ["/koda/assistant/n.ipynb", "modified"],
      undefined,
    ]);
    expect(lines(changes[0]!)).toEqual([
      "2  two",
      "3  three",
      "4  four",
      "5 -five",
      "5 +FIVE",
      "6  six",
      "7  seven",
      "8  eight",
    ]);
    expect(lines(changes[1]!)).toEqual(["1 -old", "1 +new", "2  keep"]);
    expect(lines(changes[2]!)).toEqual(["1 +hello"]);
    expect(lines(changes[3]!)).toEqual(["Cell c1", "1 -x = 1", "1 +x = 2", "2  print(x)"]);
  });

  test("the transcript gives the same changes back", () => {
    const live = editTools(replay(edits).conversation).map((t) => t.change);
    expect(editTools(fromTranscript(editsTranscript, "s").conversation).map((t) => t.change)).toEqual(live);
  });

  test("a prompt's preview, against the file as it was, is what the edit then did", () => {
    const c = replay(edits).conversation;
    const before: Record<string, string | null> = {
      "a.txt": "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n",
      "b.txt": "old\nkeep\n",
      "c.txt": null,
      "n.ipynb": JSON.stringify({ cells: [{ id: "c1", source: ["x = 1\n", "print(x)"] }] }),
    };
    const prompts = c.items.filter((i): i is PermissionItem => i.kind === "permission" && i.state === "allowed");
    expect(prompts).toHaveLength(4);
    for (const p of prompts) {
      const preview = previewEdit(p.edit!, before[p.edit!.path.split("/").pop()!]);
      expect(preview).toEqual({ change: editTools(c).find((t) => t.id === p.toolUseId)!.change, complete: true });
    }
  });
});

describe("previews", () => {
  test("replace all, and new text with $ in it", () => {
    expect(lines(previewEdit(replace("a", "$&", true), "a\nb\na\n").change)).toEqual([
      "1 -a",
      "1 +$&",
      "2  b",
      "3 -a",
      "3 +$&",
    ]);
    expect(lines(previewEdit(replace("a", "$&"), "a\nb\na\n").change)).toEqual(["1 -a", "1 +$&", "2  b", "3  a"]);
  });

  test("text that isn't in the file, or a file that can't be read: the edit itself, without line numbers", () => {
    for (const current of ["something else\n", undefined]) {
      const { change } = previewEdit(replace("x", "y"), current);
      expect(lines(change)).toEqual(["? -x", "? +y"]);
      expect(change.status).toBe("modified");
    }
  });

  test("writing over a file that can't be read says it's not the whole story", () => {
    const write: ProposedEdit = { kind: "write", path: "/a", content: "x\n" };
    expect(previewEdit(write, undefined).complete).toBe(false);
    expect(previewEdit(write, "x\n")).toMatchObject({ complete: true, change: { hunks: [], additions: 0 } });
    expect(previewEdit(write, null).change.status).toBe("added");
  });

  test("CRLF files compare by their lines", () => {
    expect(lines(previewEdit(replace("a\nb", "a\nc"), "a\r\nb\r\n").change)).toEqual(["1  a", "2 -b", "2 +c"]);
  });

  test("a notebook's cell that isn't found isn't the whole story", () => {
    const cell: ProposedEdit = { kind: "cell", path: "/n.ipynb", mode: "replace", cellId: "zz", source: "x" };
    expect(previewEdit(cell, '{"cells":[]}').complete).toBe(false);
    expect(previewEdit({ ...cell, mode: "insert" }, undefined)).toMatchObject({
      complete: true,
      change: { hunks: [{ header: "New cell" }] },
    });
  });
});

test("hunks far apart are kept apart, and a missing last newline isn't a line", () => {
  const before = Array.from({ length: 30 }, (_, i) => `l${i + 1}`).join("\n");
  const change = textChange("/a", before, before.replace("l2\n", "L2\n").replace("l30", "L30"));
  expect(change.hunks.map((h) => h.header)).toEqual(["", "⋯"]);
  expect(change).toMatchObject({ additions: 2, deletions: 2 });
});

test("the first lines of a long change, across hunks", () => {
  const change = patchChange("/a", [
    { oldStart: 1, newStart: 1, lines: ["-a", "+b"] },
    { oldStart: 9, newStart: 9, lines: ["-c", "+d"] },
  ]);
  expect(lines(firstLines(change, 3).change)).toEqual(["1 -a", "1 +b", "⋯", "9 -c"]);
  expect(firstLines(change, 3).total).toBe(4);
  expect(firstLines(change, 4).change).toBe(change);
});
