import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { type ILinkProvider, type IBufferLine, Terminal, type ITheme } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { knownTicketProjects, openLink, openTicket } from "../lib/app";
import { flagsReply, kittyKey, type KittyFlags, popped, pushed, setFlags } from "../lib/kittyKeys";
import { clipboardText, clipboardWrite } from "../lib/native";
import { withAlpha } from "../lib/terminalColors";
import { findTicketKeys } from "../lib/tickets";

/** The terminal's colours, from the app's own. */
function theme(): ITheme {
  const css = getComputedStyle(document.documentElement);
  const v = (name: string) => css.getPropertyValue(name).trim();
  return {
    background: v("--surface"),
    foreground: v("--text"),
    cursor: v("--text"),
    cursorAccent: v("--surface"),
    // As #rrggbbaa: xterm can't read a see-through color-mix(), and its fallback is invisible on white.
    selectionBackground: withAlpha(v("--accent"), 0.35),
  };
}

function clickLink(e: MouseEvent, uri: string) {
  e.preventDefault();
  openLink(uri, e.metaKey);
}

/** A buffer line's text, and the column (0-based) each of its UTF-16 units is drawn at. */
function lineText(line: IBufferLine): { text: string; cols: number[] } {
  let text = "";
  const cols: number[] = [];
  for (let x = 0; x < line.length; x++) {
    const cell = line.getCell(x);
    // The second half of a wide character has no text of its own.
    if (!cell || cell.getWidth() === 0) continue;
    const chars = cell.getChars() || " ";
    text += chars;
    for (let i = 0; i < chars.length; i++) cols.push(x);
  }
  return { text, cols };
}

/**
 * Ticket keys of projects Koda knows (PAY-123, #PAY-123) as links: a click
 * opens the ticket in the side panel's Jira site, ⌘-click in the browser.
 */
function ticketLinks(term: Terminal): ILinkProvider {
  return {
    provideLinks(y, callback) {
      const projects = knownTicketProjects();
      const line = projects.length ? term.buffer.active.getLine(y - 1) : undefined;
      if (!line) return callback(undefined);
      const { text, cols } = lineText(line);
      const links = findTicketKeys(text, projects).map((m) => ({
        range: { start: { x: cols[m.start] + 1, y }, end: { x: cols[m.end - 1] + 1, y } },
        text: text.slice(m.start, m.end),
        decorations: { pointerCursor: true, underline: true },
        activate: (e: MouseEvent) => {
          e.preventDefault();
          openTicket(m.key, e.metaKey);
        },
      }));
      callback(links.length ? links : undefined);
    },
  };
}

/**
 * An xterm.js terminal drawn in `el`, sized to it, in the app's colours:
 * Unicode 11 widths, WebGL when it's there, and links that open (see
 * `openLink`), both the URLs it finds in the text and OSC 8 hyperlinks, and
 * ticket keys (see `ticketLinks`).
 */
export function openTerminal(el: HTMLElement) {
  const term = new Terminal({
    allowProposedApi: true,
    fontFamily: '"SF Mono", ui-monospace, Menlo, monospace',
    fontSize: 12,
    lineHeight: 1.15,
    macOptionIsMeta: true,
    // Option-drag selects text even when a program (Claude Code, say) has the mouse; ⌘C copies it.
    macOptionClickForcesSelection: true,
    cursorBlink: true,
    scrollback: 10_000,
    theme: theme(),
    linkHandler: { activate: clickLink, allowNonHttpProtocols: true },
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  const unicode = new Unicode11Addon();
  term.loadAddon(unicode);
  term.unicode.activeVersion = "11";
  term.loadAddon(new WebLinksAddon(clickLink));
  term.registerLinkProvider(ticketLinks(term));
  term.open(el);
  try {
    const gl = new WebglAddon();
    gl.onContextLoss(() => gl.dispose());
    term.loadAddon(gl);
  } catch {
    // Without WebGL, xterm draws with the DOM.
  }
  fit.fit();
  return { term, fit };
}

/**
 * The kitty keyboard protocol, as far as `kittyKeys` speaks it: answers a
 * program asking for it (through `reply`, to the program) and keeps the flags
 * it turns on. `key` gives what to send for a key press instead of xterm's
 * bytes, or null; `reset` turns it off, for a new program in the terminal.
 */
export function kittyKeyboard(term: Terminal, reply: (data: string) => void) {
  let stack: KittyFlags = [];
  const num = (p: number | number[] | undefined) => (typeof p === "number" ? p : 0);
  term.parser.registerCsiHandler({ prefix: "?", final: "u" }, () => {
    reply(flagsReply(stack));
    return true;
  });
  term.parser.registerCsiHandler({ prefix: ">", final: "u" }, (params) => {
    stack = pushed(stack, num(params[0]));
    return true;
  });
  term.parser.registerCsiHandler({ prefix: "<", final: "u" }, (params) => {
    stack = popped(stack, num(params[0]));
    return true;
  });
  term.parser.registerCsiHandler({ prefix: "=", final: "u" }, (params) => {
    stack = setFlags(stack, num(params[0]), num(params[1]) || 1);
    return true;
  });
  return {
    key: (e: KeyboardEvent) => kittyKey(stack, e),
    reset: () => {
      stack = [];
    },
  };
}

/**
 * ⌘C copies the selection, ⌘V pastes text (or calls `noText`, when the
 * clipboard holds something else). Other ⌘ shortcuts belong to the app (⌘K
 * opens the assistant; Ctrl-L or `clear` clear the screen). Returns xterm's answer for a keydown: whether it handles the key.
 */
export function metaKeys(term: Terminal, e: KeyboardEvent, noText?: () => void) {
  if (e.metaKey && e.key === "c") {
    const text = term.getSelection();
    if (text) void clipboardWrite(text);
    return false;
  }
  if (e.metaKey && e.key === "v") {
    e.preventDefault();
    void clipboardText().then((text) => (text ? term.paste(text) : noText?.()));
    return false;
  }
  return !e.metaKey;
}
