import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn(), revealItemInDir: vi.fn() }));

import { byDay, subtaskJournal } from "./journal";
import { conversationDates, memorySections } from "./stories";
import { dayOf } from "./text";

const line = (
  kind: string,
  text: string,
  role = "task",
  subtask: string | null = "a",
  at = "2026-12-23T16:18:00.000Z",
) => JSON.stringify({ id: text, at, by: { who: "x", role }, kind, subtask, text });
const say = (kind: string, text: string, role?: string) => subtaskJournal(line(kind, text, role), "a")[0];

describe("a subtask's journal", () => {
  it("has only its own lines, latest first, and skips ones that don't read", () => {
    const log = [
      line("spec", "one"),
      line("spec", "two", "plan", "b"),
      line("message", '→ x: about "a"', "plan", null),
      '{"subtask":"a", cut',
      line("now", '"A": now: Building', "task", "a", "2026-12-24T09:00:00.000Z"),
      "",
    ].join("\n");
    expect(subtaskJournal(log, "a").map((l) => l.text)).toEqual(["Now: Building", "Its Claude wrote the spec"]);
  });

  it("says a status with the now line set with it, which may have a semicolon", () => {
    expect(say("subtask.status", '"A": todo → in_progress; now: Reading; then building')).toEqual({
      id: '"A": todo → in_progress; now: Reading; then building',
      at: "2026-12-23T16:18:00.000Z",
      text: "In progress: Reading; then building",
      commits: [],
      now: "Reading; then building",
    });
    expect(say("subtask.status", '"A": in_review → done; now line cleared', "plan").text).toBe(
      "Marked done by the planner",
    );
    expect(say("subtask.status", '"A": in_progress → in_review').text).toBe("In review");
  });

  it("reads steps, with their commits", () => {
    expect(say("step.status", '"A": step 2 "Say "hi"; wave" done, 5d6e7f8, 1a2b3c4')).toMatchObject({
      text: 'Step 2 done: Say "hi"; wave',
      commits: ["5d6e7f8", "1a2b3c4"],
    });
    expect(say("step.status", '"A": step 1 "Ask" blocked (waiting on design team)').text).toBe(
      "Step 1 blocked on design team: Ask",
    );
    expect(say("step.commit", '"A": step 1 "Build": abc1234')).toMatchObject({
      text: "Step 1 committed: Build",
      commits: ["abc1234"],
    });
    expect(say("step.added", '"A": step 1 added: "Build" (done); step 2 added: "Test"').text).toBe(
      "Step 1 added: Build; Step 2 added: Test",
    );
  });

  it("says who a message is from, or to", () => {
    expect(say("message", "→ a's Claude: Build it", "plan").text).toBe("Planner: Build it");
    expect(say("message", "→ the plan's Claude: Built", "task").text).toBe("To the planner: Built");
  });

  it("keeps the rest in its words", () => {
    expect(say("gotcha", "Mind the gap").text).toBe("Gotcha: Mind the gap");
    expect(say("notes.left", "Left a note: Hi", "user").text).toBe("You left a note: Hi");
    expect(say("memory", "Wrote its memory: Outcome").text).toBe("Its Claude wrote its memory: Outcome");
    expect(say("github.merged", 'o/r#1 merged: "API"', "github").text).toBe('o/r#1 merged: "API"');
    expect(say("subtask.renamed", '"B": renamed from "A"').text).toBe('Renamed from "A"');
  });

  it("goes by day", () => {
    const lines = [{ at: "2" }, { at: "2" }, { at: "1" }].map((l, i) => ({ ...l, id: `${i}`, text: "", commits: [] }));
    expect(byDay(lines, (at) => at).map((d) => [d.day, d.lines.length])).toEqual([
      ["2", 2],
      ["1", 1],
    ]);
  });
});

describe("dates in short", () => {
  const now = new Date(2026, 11, 23, 20);
  const on = (y: number, m: number, d: number, h = 9, min = 5) => new Date(y, m - 1, d, h, min).toISOString();

  it("says today, the day, and another year's", () => {
    expect(dayOf(on(2026, 12, 23), now)).toBe("Today");
    expect(dayOf(on(2026, 12, 15), now)).toBe("15 Dec");
    expect(dayOf(on(2025, 12, 15), now)).toBe("15 Dec 2025");
  });

  it("says how long a conversation lasted", () => {
    const of = (startedAt: string, lastOpenedAt: string) => conversationDates({ startedAt, lastOpenedAt }, now);
    expect(of(on(2026, 12, 12), on(2026, 12, 13))).toBe("12 – 13 Dec");
    expect(of(on(2026, 11, 30), on(2026, 12, 2))).toBe("30 Nov – 2 Dec");
    expect(of(on(2026, 12, 13, 22, 56), on(2026, 12, 13, 23))).toBe("13 Dec, 22:56");
    expect(of(on(2026, 12, 15), on(2026, 12, 23))).toBe("15 Dec – today");
    expect(of(on(2026, 12, 23, 15, 53), on(2026, 12, 23, 16))).toBe("Today, 15:53");
  });
});

it("reads every section of a memory, in its order", () => {
  expect(
    memorySections("# Memory\n\n## Outcome\n\n## Next\nShip\n\n## Mine\n### Sub\nx").map((s) => s.heading),
  ).toEqual(["Next", "Mine"]);
});
