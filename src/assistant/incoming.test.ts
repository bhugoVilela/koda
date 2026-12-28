import { describe, expect, test } from "vitest";

import { envelope, incomingOf, parseEnvelope } from "./incoming";

describe("a plan's message to the assistant", () => {
  const m = {
    who: 'the Claude working on "Search box"',
    plan: "k1",
    planTitle: 'Koda "dev"',
    reply: 'koda send search --plan k1 --session t1 "…"',
    body: "  Shipped.\n\nSee #12.  ",
  };

  test("says who sent it, that it isn't approval, and how to answer", () => {
    const text = envelope(m);
    expect(text).toContain("isn't the user's words or approval");
    expect(text).toContain('To answer: `koda send search --plan k1 --session t1 "…"`');
    expect(text.endsWith("\n\nShipped.\n\nSee #12.")).toBe(true);
    expect(envelope({ ...m, reply: null })).toContain("It can't be answered.");
  });

  test("reads back what it wrote", () => {
    expect(parseEnvelope(envelope(m))).toEqual({
      from: { who: m.who, plan: "k1", planTitle: 'Koda "dev"' },
      body: "Shipped.\n\nSee #12.",
    });
    expect(parseEnvelope("Message from me in the Koda plan, hello")).toBeNull();
    expect(parseEnvelope("hello")).toBeNull();
  });

  test("comes from a CLI request", () => {
    expect(
      incomingOf({ plan: "k1", planTitle: "Koda", from: "the plan's Claude", reply: "", message: " hi " }),
    ).toEqual({
      plan: "k1",
      planTitle: "Koda",
      who: "the plan's Claude",
      reply: null,
      body: "hi",
    });
    expect(incomingOf({ plan: "../x", message: "hi" })).toEqual({ error: "Say which plan the message is from." });
    expect(incomingOf({ plan: "k1", message: " " })).toEqual({ error: "The message is empty." });
  });
});
