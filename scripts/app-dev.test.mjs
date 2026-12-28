import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { endGroup, freePort, parseArgs, seedPlan, worktreeInstance } from "./app-dev.mjs";

describe("worktreeInstance", () => {
  it("is the same for a path, and another's for another", () => {
    const a = worktreeInstance("/w/a/koda", "koda/one");
    expect(worktreeInstance("/w/a/koda", "koda/one")).toEqual(a);
    const b = worktreeInstance("/w/b/koda", "koda/two");
    expect(b.id).not.toBe(a.id);
    expect(b.port).not.toBe(a.port);
    expect(a.id).toMatch(/^io\.github\.bhugovilela\.koda\.dev\.w[0-9a-f]{10}$/);
    expect(a.data).toBe("/w/a/koda/.koda-dev");
  });

  it("is named after the branch, or the folder without one", () => {
    expect(worktreeInstance("/w/a", "koda/one").name).toBe("Koda Dev (koda-one)");
    expect(worktreeInstance("/w/a", "").name).toBe("Koda Dev (a)");
  });
});

describe("parseArgs", () => {
  it("takes the plans to copy and leaves the rest for tauri", () => {
    expect(parseArgs(["--release"])).toEqual({ seed: null, rest: ["--release"] });
    expect(parseArgs(["--seed", "a", "b", "--release"])).toEqual({ seed: ["a", "b"], rest: ["--release"] });
    expect(parseArgs(["--seed"])).toEqual({ seed: [], rest: [] });
  });
});

describe("freePort", () => {
  it("skips a port that's taken", async () => {
    const server = createServer();
    await new Promise((done) => server.listen({ port: 0, host: "localhost" }, done));
    const { port } = server.address();
    expect(await freePort(port)).toBeGreaterThan(port);
    await new Promise((done) => server.close(done));
  });
});

describe("endGroup", () => {
  it("ends what the process started, even when it ignores being asked", async () => {
    const script = `trap '' TERM; sleep 60 & echo $!; wait; sleep 60`;
    const parent = spawn("/bin/sh", ["-c", script], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    const child = Number(await new Promise((done) => parent.stdout.once("data", done)));
    const ended = new Promise((done) => parent.once("exit", done));
    await endGroup(parent.pid, 200);
    await ended;
    await expect
      .poll(() => {
        try {
          return process.kill(child, 0);
        } catch {
          return "gone";
        }
      })
      .toBe("gone");
  });
});

describe("seedPlan", () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "koda-seed-"));
    mkdirSync(join(dir, "from/stories/plan1/status"), { recursive: true });
    writeFileSync(join(dir, "from/stories/plan1/memory.md"), "hello");
    writeFileSync(join(dir, "from/stories/plan1/sessions.json"), '[{"id":"x"}]');
  });
  afterEach(() => rmSync(dir, { recursive: true }));

  it("copies a plan without its conversations, once", () => {
    const [from, to] = [join(dir, "from"), join(dir, "to")];
    expect(seedPlan(from, to, "plan1")).toBe(true);
    const plan = join(to, "stories/plan1");
    expect(readFileSync(join(plan, "memory.md"), "utf8")).toBe("hello");
    expect(readFileSync(join(plan, "sessions.json"), "utf8")).toBe("[]\n");
    expect(existsSync(join(plan, "status"))).toBe(false);
    writeFileSync(join(plan, "memory.md"), "changed");
    expect(seedPlan(from, to, "plan1")).toBe(false);
    expect(readFileSync(join(plan, "memory.md"), "utf8")).toBe("changed");
  });

  it("refuses a plan that isn't there", () => {
    expect(() => seedPlan(join(dir, "from"), join(dir, "to"), "nope")).toThrow("No plan nope");
    expect(() => seedPlan(join(dir, "from"), join(dir, "to"), "..")).toThrow("No plan");
  });
});
