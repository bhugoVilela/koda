/**
 * Arrows drawn as a bus: the arrows leaving a card share one vertical trunk
 * just past it, and the arrows into a card whose sources each lead nowhere
 * else share one just before it. Corners shrink to fit, so an arrow never
 * overshoots and comes back. All arrows run left to right, handle to handle.
 */

/** How far past a source (or before a target) a shared trunk runs. */
export const TRUNK = 20;
/** A shared trunk never hugs its card closer than this. */
export const MIN_TRUNK = 8;
/** The largest corner. */
export const RADIUS = 8;

/** Where an arrow's vertical run goes: a distance from its source or its target, or (null) the midpoint. */
export type Bus = { side: "source" | "target"; d: number } | null;

export interface Ends {
  id: string;
  from: string;
  to: string;
  /** The source handle's x, and the target handle's. */
  sx: number;
  tx: number;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** The trunk each arrow uses, chosen with the other arrows at its ends in view. */
export function busTrunks(edges: Ends[]): Map<string, Bus> {
  const outs = new Map<string, Ends[]>();
  const ins = new Map<string, Ends[]>();
  for (const e of edges) {
    outs.set(e.from, [...(outs.get(e.from) ?? []), e]);
    ins.set(e.to, [...(ins.get(e.to) ?? []), e]);
  }
  // Shared by every arrow at that end, so they all turn on one line: as far
  // out as TRUNK, closer when the nearest end is too near for it.
  const distance = (group: Ends[]) => {
    const gaps = group.map((e) => e.tx - e.sx).filter((g) => g > 0);
    return gaps.length ? clamp(Math.min(...gaps) / 2, MIN_TRUNK, TRUNK) : TRUNK;
  };
  const out = new Map<string, Bus>();
  for (const group of outs.values()) {
    if (group.length < 2) continue;
    const d = distance(group);
    for (const e of group) out.set(e.id, { side: "source", d });
  }
  for (const group of ins.values()) {
    // An arrow already on its source's trunk stays there.
    const lone = group.filter((e) => !out.has(e.id));
    if (group.length < 2 || !lone.length) continue;
    const d = distance(lone);
    for (const e of lone) out.set(e.id, { side: "target", d });
  }
  for (const e of edges) if (!out.has(e.id)) out.set(e.id, null);
  return out;
}

/** The x of an arrow's vertical run on its trunk; the midpoint when there's no room for the trunk. */
export function turnX(sx: number, tx: number, bus: Bus): number {
  const gap = tx - sx;
  return bus && gap >= 2 * bus.d ? (bus.side === "source" ? sx + bus.d : tx - bus.d) : sx + gap / 2;
}

/**
 * The SVG path from (sx, sy) to (tx, ty) along its trunk, or null when the
 * target is behind its source (someone dragged it there), for the caller to
 * draw some other way. `x` is where it turns, when that isn't its trunk (a bend on the move).
 */
export function busPath(
  sx: number,
  sy: number,
  tx: number,
  ty: number,
  bus: Bus,
  x = turnX(sx, tx, bus),
): string | null {
  if (tx <= sx) return null;
  if (Math.abs(ty - sy) < 1) return `M ${sx},${sy} L ${tx},${ty}`;
  const r = Math.min(RADIUS, x - sx, tx - x, Math.abs(ty - sy) / 2);
  const dy = ty > sy ? r : -r;
  return [
    `M ${sx},${sy}`,
    `L ${x - r},${sy}`,
    `Q ${x},${sy} ${x},${sy + dy}`,
    `L ${x},${ty - dy}`,
    `Q ${x},${ty} ${x + r},${ty}`,
    `L ${tx},${ty}`,
  ].join(" ");
}
