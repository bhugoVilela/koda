/** Where a subtask's row sits in its series' card, on the graph: what a jump to it goes to, and what lights up. */

import type { Box } from "./flight";

/** What's read of an element in the page. Its offsets don't change with the zoom, or while its graph isn't seen. */
export interface Placed {
  offsetLeft: number;
  offsetTop: number;
  offsetWidth: number;
  offsetHeight: number;
  clientLeft: number;
  clientTop: number;
  offsetParent: unknown;
}

/** A row's box on the graph, from its card's: `node` is the card's element, somewhere above the row's. */
export function rowBox(card: Box, row: Placed, node: Placed): Box {
  let { x, y } = card;
  for (let el: Placed | null = row; el && el !== node; el = el.offsetParent as Placed | null) {
    x += el.offsetLeft;
    y += el.offsetTop;
    // An offset is from inside the parent's border.
    const parent = el.offsetParent as Placed | null;
    x += parent?.clientLeft ?? 0;
    y += parent?.clientTop ?? 0;
  }
  return { x, y, width: row.offsetWidth, height: row.offsetHeight };
}
