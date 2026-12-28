/**
 * Keyboard focus on a board: a grid of columns, each a list of card keys.
 * Pure functions, so the movement rules can be tested without a UI.
 */

export type Grid = string[][];

function locate(grid: Grid, key: string | null): [number, number] | null {
  if (!key) return null;
  for (let c = 0; c < grid.length; c++) {
    const r = grid[c].indexOf(key);
    if (r >= 0) return [c, r];
  }
  return null;
}

/** The first card of the first column that has any. */
function first(grid: Grid): string | null {
  return grid.find((col) => col.length)?.[0] ?? null;
}

/**
 * Move by `dc` columns or `dr` rows. Up and down stay in the column and stop
 * at its ends; left and right skip empty columns and keep the row where they
 * can. With nothing focused (or the focused card gone), any move focuses the
 * first card.
 */
export function moveFocus(grid: Grid, key: string | null, dc: number, dr: number): string | null {
  const at = locate(grid, key);
  if (!at) return first(grid);
  const [c, r] = at;
  if (dr) {
    const col = grid[c];
    return col[Math.max(0, Math.min(col.length - 1, r + dr))];
  }
  for (let next = c + dc; next >= 0 && next < grid.length; next += dc) {
    const col = grid[next];
    if (col.length) return col[Math.min(r, col.length - 1)];
  }
  return key;
}
