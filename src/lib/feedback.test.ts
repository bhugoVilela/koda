import { describe, expect, it, vi } from "vitest";

vi.mock("./native", () => ({ run: vi.fn(), storeDir: vi.fn(), storeRead: vi.fn() }));
const { pendingFeedback } = await import("./feedback");

const entry = (at: string, outcome?: "posted" | "skipped") => ({
  at,
  outcome,
  pr: "acme/api#1",
  round: 1,
  model: "sonnet",
  findingId: "F1",
  severity: "nit",
  file: null,
  line: null,
  suggested: "s",
  submitted: outcome === "skipped" ? null : "t",
  event: "COMMENT" as const,
});

describe("pendingFeedback", () => {
  it("counts posted comments after the last improvement, never skipped ones", () => {
    const entries = [entry("t1"), entry("t2", "posted"), entry("t3", "skipped"), entry("t4", "posted")];
    expect(pendingFeedback(entries, null).map((e) => e.at)).toEqual(["t1", "t2", "t4"]);
    expect(pendingFeedback(entries, "t2").map((e) => e.at)).toEqual(["t4"]);
  });
});
