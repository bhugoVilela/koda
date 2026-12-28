import type { InternalNode } from "@xyflow/react";

/**
 * The cards React Flow has a size for but no handles, so it draws none of
 * their arrows, and never looks again by itself. It happens when the nodes are
 * re-made (a status changed, say) in the frame a new card is first measured:
 * React Flow is given the card without its size once more, forgets the handles
 * it just found, then gets the size back but not them.
 */
export function lostHandles(nodes: Iterable<Pick<InternalNode, "id" | "measured" | "internals">>): string[] {
  const out: string[] = [];
  for (const n of nodes) if (n.measured.width && n.measured.height && !n.internals.handleBounds) out.push(n.id);
  return out;
}
