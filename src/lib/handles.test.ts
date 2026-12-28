import type { InternalNode, Node } from "@xyflow/react";
import { adoptUserNodes } from "@xyflow/system";
import { describe, expect, it } from "vitest";
import { lostHandles } from "./handles";

describe("lostHandles", () => {
  // React Flow's own bookkeeping, given a new card the way the graph gives it.
  const flow = () => {
    const lookup = new Map<string, InternalNode>();
    const card = (measured?: { width: number; height: number }): Node => ({
      id: "a",
      position: { x: 0, y: 0 },
      data: {},
      ...(measured && { measured }),
    });
    return {
      lookup,
      give: (measured?: { width: number; height: number }) => adoptUserNodes([card(measured)], lookup, new Map()),
      // What React Flow does when it measures a card.
      measure: () => {
        const n = lookup.get("a")!;
        lookup.set("a", {
          ...n,
          measured: size,
          internals: { ...n.internals, handleBounds: { source: [], target: [] } },
        });
      },
    };
  };
  const size = { width: 240, height: 60 };

  it("is empty while a card waits to be measured, and once it is", () => {
    const { lookup, give, measure } = flow();
    give();
    expect(lostHandles(lookup.values())).toEqual([]);
    measure();
    give(size);
    expect(lostHandles(lookup.values())).toEqual([]);
  });

  it("finds a card re-made without its size just after it was measured", () => {
    const { lookup, give, measure } = flow();
    give();
    measure();
    give();
    give(size);
    expect(lostHandles(lookup.values())).toEqual(["a"]);
    measure();
    expect(lostHandles(lookup.values())).toEqual([]);
  });
});
