import { describe, expect, it, vi } from "vitest";
import type { Finding, Round } from "./types";

vi.mock("./native", () => ({ storeWrite: vi.fn(async () => undefined) }));
vi.mock("./reviewQueue", () => ({ reviewDir: (key: string) => `reviews/${key}` }));
(globalThis as unknown as { window: unknown }).window = globalThis;

const { applyEdit, parseEdit } = await import("./reviewEdits");

const finding = (id: string, more: Partial<Finding> = {}): Finding => ({
  id,
  severity: "medium",
  title: `Title ${id}`,
  file: "src/a.ts",
  line: 10,
  explanation: "Why",
  suggestion: null,
  comment: `Comment ${id}`,
  status: "new",
  ...more,
});

const round = (findings: Finding[]): Round =>
  ({
    meta: { round: 2, sha: "abc" },
    result: { verdict: "needs_changes", risk: "low", summary: "", whereToLook: [], findings, questions: [] },
  }) as unknown as Round;

const ctx = { posted: [] as string[], drafts: {}, usedIds: [] as string[], now: "2026-12-20T10:00:00.000Z" };

const ok = (r: ReturnType<typeof applyEdit>) => {
  if ("error" in r) throw new Error(r.error);
  return r;
};

describe("parseEdit", () => {
  it("checks the fields a request gives", () => {
    expect(parseEdit({ action: "update", id: "F1", fields: { severity: "huge" } })).toEqual({
      error: "severity is one of high, medium, low, nit.",
    });
    expect(parseEdit({ action: "update", id: "F1", fields: { line: 0 } })).toHaveProperty("error");
    expect(parseEdit({ action: "update", id: "F1", fields: {} })).toHaveProperty("error");
    expect(parseEdit({ action: "update", id: "F1", fields: { file: "", line: null, title: " T " } })).toEqual({
      action: "update",
      id: "F1",
      fields: { title: "T", file: null, line: null },
    });
    expect(parseEdit({ action: "add", fields: { title: "T" } })).toEqual({
      error: "A new finding needs severity, explanation, comment.",
    });
    expect(parseEdit({ action: "dismiss", id: "F1", reason: " " })).toHaveProperty("error");
    expect(parseEdit({ action: "restore" })).toHaveProperty("error");
  });
});

describe("applyEdit", () => {
  it("adds a tagged finding with an id no earlier one used", () => {
    const fields = { severity: "high", title: "New", explanation: "E", comment: "C" } as const;
    const r = ok(applyEdit(round([finding("F1")]), { action: "add", fields }, { ...ctx, usedIds: ["C1"] }));
    expect(r.id).toBe("C2");
    expect(r.round.result.findings[1]).toEqual({
      ...fields,
      id: "C2",
      file: null,
      line: null,
      suggestion: null,
      status: "new",
      conversation: { added: true, at: ctx.now },
    });
  });

  it("keeps the review's own values of what it changes, and forgets a change undone", () => {
    const edit = (r: Round, fields: Partial<Finding>) => ok(applyEdit(r, { action: "update", id: "f1", fields }, ctx));
    const once = edit(round([finding("F1")]), { severity: "low", title: "Better" });
    expect(once.round.result.findings[0]).toMatchObject({
      severity: "low",
      title: "Better",
      conversation: { was: { severity: "medium", title: "Title F1" } },
    });
    const twice = edit(once.round, { severity: "high" });
    expect(twice.round.result.findings[0].conversation?.was).toEqual({ severity: "medium", title: "Title F1" });
    const back = edit(twice.round, { severity: "medium", title: "Title F1" });
    expect(back.round.result.findings[0]).toEqual(finding("F1"));
    expect(edit(back.round, { title: "Title F1" }).note).toMatch(/nothing changed/);
  });

  it("refuses posted findings and lines without a file", () => {
    const r = round([finding("F1")]);
    const posted = { ...ctx, posted: ["F1"] };
    expect(applyEdit(r, { action: "update", id: "F1", fields: { title: "X" } }, posted)).toEqual({
      error: "F1 is posted on GitHub already: Koda can't change or dismiss it.",
    });
    expect(applyEdit(r, { action: "dismiss", id: "F1", reason: "no" }, posted)).toHaveProperty("error");
    expect(applyEdit(r, { action: "update", id: "F1", fields: { file: null } }, ctx)).toEqual({
      error: "A line needs a file.",
    });
    expect(applyEdit(r, { action: "update", id: "F9", fields: { title: "X" } }, ctx)).toEqual({
      error: "Round 2 has no finding F9 (it has F1).",
    });
  });

  it("moves an unedited draft to the new comment, and offers it beside my own words", () => {
    const r = round([finding("F1"), finding("F2")]);
    const drafts = { F1: { checked: true, text: "Comment F1" }, F2: { checked: true, text: "My words" } };
    const one = ok(applyEdit(r, { action: "update", id: "F1", fields: { comment: "New" } }, { ...ctx, drafts }));
    expect(one.drafts.F1).toEqual({ checked: true, text: "New" });
    expect(one.round.result.findings[0].conversation?.offered).toBeUndefined();
    const two = ok(applyEdit(r, { action: "update", id: "F2", fields: { comment: "New" } }, { ...ctx, drafts }));
    expect(two.drafts.F2).toEqual({ checked: true, text: "My words" });
    expect(two.round.result.findings[1]).toMatchObject({ comment: "New", conversation: { offered: true } });
    expect(two.note).toMatch(/keeps their text/);
  });

  it("dismisses out of my review, and restores", () => {
    const drafts = { F1: { checked: true, text: "Comment F1" } };
    const gone = ok(
      applyEdit(
        round([finding("F1")]),
        { action: "dismiss", id: "F1", reason: "Handled upstream" },
        { ...ctx, drafts },
      ),
    );
    expect(gone.round.result.findings[0].conversation?.dismissed).toEqual({ reason: "Handled upstream", at: ctx.now });
    expect(gone.drafts.F1.checked).toBe(false);
    expect(applyEdit(gone.round, { action: "update", id: "F1", fields: { title: "X" } }, ctx)).toHaveProperty("error");
    const back = ok(applyEdit(gone.round, { action: "restore", id: "F1" }, ctx));
    expect(back.round.result.findings[0]).toEqual(finding("F1"));
    expect(applyEdit(back.round, { action: "restore", id: "F1" }, ctx)).toEqual({ error: "F1 isn't dismissed." });
  });
});
