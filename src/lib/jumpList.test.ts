import { describe, expect, it } from "vitest";
import { type JumpList, type JumpMove, JUMPS_KEPT, moveJump, NO_JUMPS, visit } from "./jumpList";

const card = (name: string) => ({ story: name === name.toUpperCase() ? "other" : "plan", node: name });
const jumps = (...names: string[]) => names.map(card).reduce((l, c) => visit(l, c), NO_JUMPS);
const on = (list: JumpList) => list.entries[list.at]?.node;
const names = (list: JumpList) => list.entries.map((e) => e.node).join("");

/** Moves in turn, each of which must find a card; `gone` are removed ones. */
const go = (list: JumpList, moves: JumpMove[], gone = "") =>
  moves.reduce((l, m) => {
    const next = moveJump(l, m, (j) => !gone.includes(j.node));
    if (!next) throw new Error(`nothing ${m} from ${on(l)}`);
    return next;
  }, list);

describe("visit", () => {
  it("keeps each card once, at my latest visit", () => {
    expect(names(jumps("a", "b", "c", "a"))).toBe("bca");
    expect(on(go(jumps("a", "b", "c", "a"), ["alternate"]))).toBe("c");
  });

  it("changes nothing on the card I'm on, and keeps what's ahead", () => {
    expect(names(jumps("a", "a", "b", "b"))).toBe("ab");
    const back = go(jumps("a", "b", "c"), ["back"]);
    expect(visit(back, card("b"))).toBe(back);
  });

  it("tells the same subtask id in two plans apart", () => {
    const list = visit(jumps("a"), { story: "other", node: "a" });
    expect(list.entries).toHaveLength(2);
  });

  it("drops what's ahead after going back", () => {
    const list = visit(go(jumps("a", "b", "c"), ["back", "back"]), card("d"));
    expect(names(list)).toBe("ad");
    expect(moveJump(list, "forward", () => true)).toBeNull();
  });

  it("keeps what's ahead of a card I only pass", () => {
    const list = visit(go(jumps("a", "b", "c"), ["back"]), card("x"), true);
    expect(names(list)).toBe("abxc");
    expect(on(go(list, ["back"]))).toBe("b");
    expect(on(go(list, ["forward"]))).toBe("c");
    expect(names(visit(list, card("a"), true))).toBe("bxac");
  });

  it("keeps the latest 100", () => {
    let list = NO_JUMPS;
    for (let i = 0; i < JUMPS_KEPT + 5; i++) list = visit(list, { story: "plan", node: `n${i}` });
    expect(list.entries).toHaveLength(JUMPS_KEPT);
    expect(on(list)).toBe(`n${JUMPS_KEPT + 4}`);
    expect(list.entries[0].node).toBe("n5");
    expect(on(go(list, ["alternate"]))).toBe(`n${JUMPS_KEPT + 3}`);
    const passing = visit(go(list, ["back"]), card("x"), true);
    expect(passing.entries).toHaveLength(JUMPS_KEPT);
    expect(on(passing)).toBe("x");
  });
});

describe("moveJump", () => {
  it("goes back and forward, and stops at the ends", () => {
    const list = jumps("a", "B", "c");
    expect(on(go(list, ["back"]))).toBe("B");
    expect(on(go(list, ["back", "back"]))).toBe("a");
    expect(on(go(list, ["back", "back", "forward"]))).toBe("B");
    expect(moveJump(go(list, ["back", "back"]), "back", () => true)).toBeNull();
    expect(moveJump(list, "forward", () => true)).toBeNull();
    for (const m of ["back", "forward", "alternate"] as const) expect(moveJump(NO_JUMPS, m, () => true)).toBeNull();
  });

  it("alternates between the last two cards, whichever way I came", () => {
    const list = jumps("a", "b", "c");
    expect(on(go(list, ["alternate"]))).toBe("b");
    expect(on(go(list, ["alternate", "alternate"]))).toBe("c");
    expect(on(go(list, ["back", "back", "alternate"]))).toBe("b");
    expect(on(go(list, ["back", "alternate"]))).toBe("c");
    expect(names(go(list, ["alternate"]))).toBe("abc");
  });

  it("skips removed cards", () => {
    const list = jumps("a", "b", "c", "d");
    expect(on(go(list, ["back"], "c"))).toBe("b");
    expect(on(go(list, ["back", "forward"], "c"))).toBe("d");
    expect(on(go(list, ["alternate"], "c"))).toBe("b");
    expect(moveJump(list, "back", (j) => j.node === "d")).toBeNull();
  });

  it("from no card, back is the one I was on last", () => {
    const list = jumps("a", "b", "c");
    const away = (l: JumpList, m: JumpMove, gone = "") => moveJump(l, m, (j) => !gone.includes(j.node), true);
    for (const m of ["back", "alternate"] as const) {
      expect(away(list, m)).toBe(list);
      expect(on(away(list, m, "c")!)).toBe("b");
      expect(away(NO_JUMPS, m)).toBeNull();
    }
    expect(away(list, "forward")).toBeNull();
    expect(on(away(go(list, ["back"]), "forward")!)).toBe("c");
  });
});
