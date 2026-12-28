import { describe, expect, test } from "vitest";

import type { ModelOption } from "../model";
import { emptyConversation } from "../model";
import { currentModel, findCommand, matchCommands, matchModels, modelName, parseSlash, prettyModel } from "./commands";

const MODELS: ModelOption[] = [
  { value: "default", model: "claude-opus-5-5", name: "Default (recommended)", description: "Opus 5.5 · …" },
  { value: "opus", model: "claude-opus-5-5", name: "Opus 5.5", description: "" },
  { value: "sonnet", model: "claude-sonnet-5-5", name: "Sonnet 5.5", description: "" },
  { value: "claude-opus-4-8", model: "claude-opus-4-8", name: "Opus 4.8", description: "", more: true },
];

describe("the / menu", () => {
  test("a draft is a command when it starts with a slash and a name", () => {
    expect(parseSlash("/")).toEqual({ name: "", args: "", spaced: false });
    expect(parseSlash("/Compact keep PRs ")).toEqual({ name: "compact", args: "keep PRs", spaced: true });
    expect(parseSlash("/model ")).toEqual({ name: "model", args: "", spaced: true });
    expect(parseSlash("hi /context")).toBeNull();
    expect(parseSlash("/usr/bin")).toBeNull();
  });

  test("only the bar's commands are offered, by any of their names", () => {
    expect(matchCommands("", null).map((c) => c.name)).toEqual(["compact", "context", "usage", "model", "clear"]);
    expect(matchCommands("co", null).map((c) => c.name)).toEqual(["compact", "context", "usage"]);
    expect(matchCommands("fr", null).map((c) => c.name)).toEqual(["clear"]);
    expect(matchCommands("color", null)).toEqual([]);
    expect(findCommand("cost", null)?.name).toBe("usage");
    expect(findCommand("init", null)).toBeUndefined();
  });

  test("a Claude Code command it doesn't have isn't offered; Koda's own always are", () => {
    expect(matchCommands("", ["compact", "usage"]).map((c) => c.name)).toEqual(["compact", "usage", "model", "clear"]);
  });

  test("models: the usual ones, older ones once typed for", () => {
    expect(matchModels("", MODELS).map((m) => m.value)).toEqual(["default", "opus", "sonnet"]);
    expect(matchModels("4.8", MODELS).map((m) => m.value)).toEqual(["claude-opus-4-8"]);
    expect(matchModels("son", MODELS).map((m) => m.value)).toEqual(["sonnet"]);
  });
});

describe("the model's name", () => {
  test("from Claude Code's list, or its id", () => {
    expect(modelName("sonnet", MODELS)).toBe("Sonnet 5.5");
    expect(modelName("claude-opus-5-5", MODELS)).toBe("Opus 5.5");
    expect(prettyModel("claude-haiku-4-5-20251001")).toBe("Haiku 4.5");
    expect(prettyModel("claude-fable-5")).toBe("Fable 5");
  });

  test("the running model while Claude runs; else the choice, or Claude Code's default", () => {
    const off = emptyConversation(null, { models: MODELS, commands: null });
    expect(currentModel(off, "")).toEqual({ name: "Opus 5.5", isDefault: true });
    expect(currentModel(off, "sonnet")).toEqual({ name: "Sonnet 5.5", isDefault: false });
    const running = { ...off, status: "idle" as const, model: "claude-sonnet-5-5" };
    expect(currentModel(running, "sonnet").name).toBe("Sonnet 5.5");
  });
});
