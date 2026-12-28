import { expect, test } from "vitest";

import { LOG_FILE, OLD_LOG_FILE, pipeLog, type LogFiles } from "./log";

function memoryFiles(kept: Record<string, string> = {}) {
  const files: LogFiles = {
    read: async (p) => kept[p] ?? null,
    write: async (p, text) => void (kept[p] = text),
    append: async (p, line) => void (kept[p] = `${kept[p] ?? ""}${line}\n`),
  };
  return { files, kept };
}
const settled = () => new Promise((r) => setTimeout(r, 5));

test("events are kept in order, a line each, with their time", async () => {
  const { files, kept } = memoryFiles();
  const log = pipeLog(files, 1000, () => 0);
  log("start");
  log("exit\n  why");
  await settled();
  log("later");
  await settled();
  expect(kept[LOG_FILE]).toBe(["start", "exit why", "later"].map((e) => `1970-01-01T00:00:00.000Z ${e}\n`).join(""));
});

test("a full log becomes the old one, counting what an earlier run left", async () => {
  const { files, kept } = memoryFiles({ [LOG_FILE]: "x".repeat(90), [OLD_LOG_FILE]: "older" });
  const log = pipeLog(files, 100, () => 0);
  log("new");
  await settled();
  expect(kept[OLD_LOG_FILE]).toBe("x".repeat(90));
  expect(kept[LOG_FILE]).toBe("1970-01-01T00:00:00.000Z new\n");
});

test("a log that can't be written stops nothing", async () => {
  const { files, kept } = memoryFiles();
  let fail = true;
  const log = pipeLog({ ...files, append: (p, l) => (fail ? Promise.reject(new Error("full")) : files.append(p, l)) });
  log("lost");
  await settled();
  fail = false;
  log("kept");
  await settled();
  expect(kept[LOG_FILE]).toMatch(/ kept\n$/);
});
