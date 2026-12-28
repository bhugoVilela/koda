import { describe, expect, test } from "vitest";

import { Approvals, GRANT_MS, parseSend } from "./approvals";
import type { ApprovalAsk } from "./model";

const plans = (id: string) => (id === "k1" ? "Koda" : id === "b2" ? "Acme" : null);
const send = (plan: string, part?: string) =>
  `koda approval send --plan ${plan}${part === undefined ? "" : ` --message "${part}"`}`;

describe("the user's approval in their words", () => {
  test("only the exact command is one; anything around it is refused", () => {
    expect(parseSend("koda send plan --plan k1 'approval send'")).toBeNull();
    expect(parseSend("git push")).toBeNull();
    expect(parseSend(send("k1"))).toEqual({ plan: "k1", part: "" });
    expect(parseSend(send("k1", "go ahead"))).toEqual({ plan: "k1", part: "go ahead" });
    expect(parseSend("koda approval send --plan k1 --message 'it''s'")).toHaveProperty("error");
    for (const c of [
      "koda approval send",
      "koda --plan k1 approval send",
      `${send("k1")} && git push`,
      `${send("k1")}; true`,
      `${send("k1")} 2>&1`,
      `${send("k1")}\nkoda list`,
      send("k1", "$(cat /tmp/x)"),
      send("k1", "`x`"),
    ])
      expect(parseSend(c), c).toHaveProperty("error");
  });

  test("the words are a whole message the user typed, never the assistant's", () => {
    const a = new Approvals(plans);
    expect(a.ask(send("k1"))).toHaveProperty("error");
    a.heard("Don't merge it yet.\nBut do push master.", 1, 2);
    a.heard("the Koda one", 2);
    expect(a.ask(send("k1"))).toMatchObject({ words: "the Koda one", planTitle: "Koda" });
    // A part chooses the message; it can't cut it.
    expect(a.ask(send("k1", "yet. but DO push"))).toEqual({
      plan: "k1",
      planTitle: "Koda",
      words: "Don't merge it yet.\nBut do push master.",
      at: 1,
      attachments: 2,
    });
    expect(a.ask(send("k1", "merge everything"))).toHaveProperty("error");
    expect(a.ask(send("nope"))).toEqual({ error: 'Koda has no plan "nope".' });
    a.forget();
    expect(a.ask(send("k1"))).toHaveProperty("error");
  });

  test("Allow is good for one send, to that plan, for a minute; only a sent one checks", () => {
    const a = new Approvals(plans);
    a.heard("Push master.", 1);
    const ask = a.ask(send("k1")) as ApprovalAsk;
    expect(a.take("k1", 0)).toBeNull();
    a.grant(ask, 0);
    expect(a.take("b2", 0)).toBeNull();
    const sent = a.take("k1", 10)!;
    expect(sent.words).toBe("Push master.");
    expect(a.take("k1", 10)).toBeNull();
    expect(a.check("b2", sent.id, 20)).toBeNull();
    expect(a.check("k1", "deadbeef00", 20)).toBeNull();
    expect(a.check("k1", sent.id, 20)).toEqual(sent);
    // Sent again, it says it was checked before.
    expect(a.check("k1", sent.id, 30)).toEqual({ ...sent, checkedAt: 20 });
    a.grant(ask, 0);
    expect(a.take("k1", GRANT_MS + 1)).toBeNull();
    // Start fresh forgets the words, not what was already given.
    a.forget();
    expect(a.check("k1", sent.id, 40)).toMatchObject({ words: "Push master." });
  });
});
