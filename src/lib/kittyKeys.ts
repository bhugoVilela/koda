/**
 * The part of the kitty keyboard protocol Koda's shell terminals speak
 * (https://sw.kovidgoyal.net/kitty/keyboard-protocol/). A program asks
 * whether the terminal has it (`CSI ? u`) and turns it on (`CSI > flags u`);
 * Claude Code does, and then reads Shift-Enter as a new line in its prompt.
 * A plain shell never turns it on, so there Shift-Enter stays a plain Enter.
 *
 * Only the keys the protocol makes unambiguous that matter to Claude Code are
 * encoded (Shift-Enter, Esc); every other key is still sent the legacy way,
 * which programs that turn the protocol on read as well.
 */

/** The flags a program has turned on, newest last. */
export type KittyFlags = number[];

/** Bit 1: report keys that are ambiguous in legacy encoding as CSI u. */
const DISAMBIGUATE = 1;

/** The most flags kept, as the protocol asks, so a program can't grow it without end. */
const MAX_DEPTH = 16;

/** The flags in effect now (0: the protocol is off). */
export function currentFlags(stack: KittyFlags) {
  return stack.at(-1) ?? 0;
}

/** The answer to `CSI ? u`: the flags in effect, which also says the terminal has the protocol. */
export function flagsReply(stack: KittyFlags) {
  return `\x1b[?${currentFlags(stack)}u`;
}

/** `CSI > flags u`: push flags. */
export function pushed(stack: KittyFlags, flags: number): KittyFlags {
  return [...stack, flags].slice(-MAX_DEPTH);
}

/** `CSI < n u`: pop n entries (1 when not given); popping them all turns the protocol off. */
export function popped(stack: KittyFlags, n: number): KittyFlags {
  return stack.slice(0, Math.max(0, stack.length - Math.max(1, n)));
}

/** `CSI = flags ; mode u`: change the flags in effect: 1 sets them, 2 adds them, 3 removes them. */
export function setFlags(stack: KittyFlags, flags: number, mode: number): KittyFlags {
  const now = currentFlags(stack);
  const next = mode === 2 ? now | flags : mode === 3 ? now & ~flags : flags;
  return stack.length ? [...stack.slice(0, -1), next] : [next];
}

type Key = Pick<KeyboardEvent, "key" | "shiftKey" | "ctrlKey" | "altKey" | "metaKey">;

/**
 * What to send for a key press under these flags instead of xterm's legacy
 * bytes, or null to let xterm send its own.
 */
export function kittyKey(stack: KittyFlags, e: Key): string | null {
  if (!(currentFlags(stack) & DISAMBIGUATE) || e.ctrlKey || e.altKey || e.metaKey) return null;
  if (e.key === "Enter" && e.shiftKey) return "\x1b[13;2u";
  if (e.key === "Escape" && !e.shiftKey) return "\x1b[27u";
  return null;
}
