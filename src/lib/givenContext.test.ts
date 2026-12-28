import { describe, expect, it } from "vitest";
import { ASSISTANT_ROLE } from "../assistant/role";
import { whatKodaGives } from "./givenContext";
import { reviewSystemParts } from "./reviewer";
import { DEFAULT_SETTINGS } from "./store";
import { PLAN_POINTER, ROLE_PROMPTS, userInstructions } from "./stories";

const settings = {
  ...DEFAULT_SETTINGS,
  plannerInstructions: "Grill me first.",
  taskInstructions: "Tests first.",
  extraInstructions: "Check the migrations.",
  commentInstructions: "",
};
const text = (parts: ReturnType<typeof whatKodaGives>, title: string) => parts.find((p) => p.title === title)?.text;

describe("whatKodaGives", () => {
  it("shows a planner Koda's own texts in full, and yours as it lands", () => {
    const parts = whatKodaGives("planner", settings);
    expect(text(parts, "Koda's role prompt for the planner")).toBe(ROLE_PROMPTS.planner);
    expect(text(parts, "The plan folder's CLAUDE.md")).toBe(PLAN_POINTER);
    // No first message from Koda: the overview comes from a hook instead.
    expect(parts.some((p) => p.title.startsWith("First message"))).toBe(false);
    expect(text(parts, "The plan's overview")).toContain("open subtasks");
    expect(text(parts, "Your Planner instructions")).toBe(userInstructions("planner", settings));
    // The role prompt comes before the user's text, as in the system prompt.
    const titles = parts.map((p) => p.title);
    expect(titles.indexOf("Koda's role prompt for the planner")).toBeLessThan(
      titles.indexOf("Your Planner instructions"),
    );
  });

  it("shows an empty field as empty", () => {
    const parts = whatKodaGives("task", { ...settings, taskInstructions: "  " });
    expect(text(parts, "Your Task Claude instructions")).toBe("");
  });

  it("gives a task Claude its work from a hook, and no first message", () => {
    const parts = whatKodaGives("task", settings);
    expect(text(parts, "Koda's role prompt for a task Claude")).toBe(ROLE_PROMPTS.task);
    expect(ROLE_PROMPTS.task).toContain("Wait for the user's first message");
    expect(ROLE_PROMPTS.task).toContain("make a worktree there on its own branch");
    expect(text(parts, "This subtask's work")).toContain("checkouts");
    expect(parts.some((p) => p.title === "The task prompt")).toBe(false);
    const titles = parts.map((p) => p.title);
    expect(titles.indexOf("The Koda briefing")).toBeLessThan(titles.indexOf("This subtask's work"));
  });

  it("shows the assistant its role, your instructions and its rules", () => {
    const parts = whatKodaGives("assistant", { ...settings, assistantInstructions: " Be brief. " });
    expect(text(parts, "Koda's role prompt for the assistant")).toBe(ASSISTANT_ROLE);
    expect(text(parts, "Your Assistant instructions")).toBe("Be brief.");
    expect(text(parts, "What it may do without asking")).toContain("Bash(gh pr merge *)");
    expect(text(parts, "What it may do without asking")).toContain("Bash(koda send plan *)");
    const titles = parts.map((p) => p.title);
    expect(titles.indexOf("Koda's role prompt for the assistant")).toBeLessThan(
      titles.indexOf("Your Assistant instructions"),
    );
  });

  it("gives a review its system prompt's parts in the order it's sent", () => {
    const parts = whatKodaGives("reviewer", settings);
    const sent = reviewSystemParts(settings.extraInstructions, "", "rules", false);
    expect(text(parts, "Koda's review instructions")).toBe(sent[0].text);
    expect(text(parts, "What it may do")).toContain(sent[1].text);
    expect(text(parts, "Your Reviewer instructions")).toBe(sent[2].text);
    expect(text(parts, "Your Comment instructions")).toBe("");
    expect(text(parts, "The repo's rules")).toMatch(/^‹.*›$/);
  });

  it("says which kinds of review have full access", () => {
    const may = text(whatKodaGives("reviewer", { ...settings, deepFullAccess: true }), "What it may do")!;
    expect(may).toMatch(/Quick reviews:\nYou may only read[^]*Deep reviews:\nYou have full access/);
  });
});
