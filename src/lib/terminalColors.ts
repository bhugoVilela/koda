/**
 * A hex colour (`#rgb` or `#rrggbb`) at `alpha` (0 to 1), as `#rrggbbaa`;
 * undefined for any other form. xterm.js reads a see-through colour only as
 * `#rrggbbaa` or `rgba()`: others it can't parse, and then it falls back to
 * its own selection colour, a white that doesn't show on a light background.
 */
export function withAlpha(color: string, alpha: number): string | undefined {
  const hex = color.trim().toLowerCase();
  const short = /^#([\da-f])([\da-f])([\da-f])$/.exec(hex);
  const rgb = short
    ? `${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`
    : /^#([\da-f]{6})$/.exec(hex)?.[1];
  if (!rgb) return undefined;
  const a = Math.round(Math.min(1, Math.max(0, alpha)) * 255);
  return `#${rgb}${a.toString(16).padStart(2, "0")}`;
}
