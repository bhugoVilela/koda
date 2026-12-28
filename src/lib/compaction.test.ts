import { describe, expect, it } from "vitest";
import { COMPACTION_LIMIT, KODA_COMPACTION, compactionText, editedCompaction, overLimit } from "./compaction";

describe("what a compaction's summary keeps", () => {
  it("is Koda's until it's edited", () => {
    const none = { plannerCompaction: null, taskCompaction: null };
    expect(compactionText("taskCompaction", none)).toBe(KODA_COMPACTION.taskCompaction);
    expect(compactionText("plannerCompaction", { ...none, plannerCompaction: "Mine" })).toBe("Mine");
    expect(compactionText("plannerCompaction", { ...none, plannerCompaction: "" })).toBe("");
  });

  it("saves only a text that differs, and an emptied one as empty", () => {
    expect(editedCompaction("taskCompaction", `${KODA_COMPACTION.taskCompaction}\n`)).toBeNull();
    expect(editedCompaction("taskCompaction", KODA_COMPACTION.plannerCompaction)).toBe(
      KODA_COMPACTION.plannerCompaction,
    );
    expect(editedCompaction("taskCompaction", " \n")).toBe("");
  });

  it("says how much is over what Claude Code takes", () => {
    expect(overLimit("x".repeat(COMPACTION_LIMIT))).toBe(0);
    expect(overLimit("é".repeat(COMPACTION_LIMIT + 3))).toBe(3);
  });
});
