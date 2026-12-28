import type { Graph } from "./stories";
import type { StoryEntry } from "./types";

/**
 * Jira ticket keys in text, such as PAY-123 or #PAY-123, turned into links.
 * Only projects Koda knows count, so UTF-8, SHA-256 or ISO-8601 stay text.
 */

/** A ticket key's project: "PAY" for "PAY-123". */
const projectOf = (key: string) => /^([A-Z][A-Z0-9_]*)-\d+$/.exec(key)?.[1] ?? null;

/** The project in a Jira board's URL, such as PAY in `…/projects/PAY/boards/12`. */
export function boardProject(boardUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(boardUrl.trim());
  } catch {
    return null;
  }
  const key = /\/projects\/([A-Za-z][A-Za-z0-9_]*)(\/|$)/.exec(url.pathname)?.[1] ?? url.searchParams.get("projectKey");
  return key && /^[A-Za-z][A-Za-z0-9_]*$/.test(key) ? key.toUpperCase() : null;
}

/**
 * The Jira projects whose keys are links: the board's in Settings, and every
 * project used as a ticket on a plan or subtask. None without a board.
 */
export function ticketProjects(
  boardUrl: string,
  stories: Record<string, Pick<StoryEntry, "ticket">>,
  graphs: Pick<Graph, "nodes">[],
): string[] {
  if (!/^https:\/\//.test(boardUrl.trim())) return [];
  const out = new Set<string>();
  const board = boardProject(boardUrl);
  if (board) out.add(board);
  const add = (ticket: string | undefined) => {
    const p = ticket ? projectOf(ticket.trim()) : null;
    if (p) out.add(p);
  };
  for (const s of Object.values(stories)) add(s.ticket);
  for (const g of graphs) for (const n of g.nodes) add(n.ticket);
  return [...out].sort();
}

export interface TicketMatch {
  /** Where the match starts and ends in the text, the `#` included. */
  start: number;
  end: number;
  /** The key, without `#`. */
  key: string;
}

const patterns = new Map<string, RegExp>();

/** Ticket keys of the given projects in `text`, with or without `#`, not inside a word, path or longer key. */
export function findTicketKeys(text: string, projects: readonly string[]): TicketMatch[] {
  if (!projects.length) return [];
  const id = projects.join("|");
  let re = patterns.get(id);
  if (!re) {
    re = new RegExp(`(?<![\\w/.#-])(#?)((?:${id})-\\d+)(?![\\w-]|\\.\\w)`, "g");
    patterns.set(id, re);
  }
  const out: TicketMatch[] = [];
  for (const m of text.matchAll(re)) out.push({ start: m.index, end: m.index + m[0].length, key: m[2] });
  return out;
}

/** Text split into plain pieces and ticket keys, for drawing. */
export function splitTickets(text: string, projects: readonly string[]): (string | TicketMatch)[] {
  const out: (string | TicketMatch)[] = [];
  let at = 0;
  for (const m of findTicketKeys(text, projects)) {
    if (m.start > at) out.push(text.slice(at, m.start));
    out.push(m);
    at = m.end;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}

// --- Markdown -------------------------------------------------------------------

/** The bits of a hast tree the plugin touches. */
export interface HastNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

/** Elements whose text stays as it is: links already, and code blocks. */
const SKIP = new Set(["a", "pre"]);

/**
 * A rehype plugin for react-markdown: ticket keys in the text become links,
 * `<a href={url} data-ticket={key}>`, where `url` gives a key's page.
 */
export function rehypeTickets(projects: readonly string[], url: (key: string) => string | null) {
  return () => (tree: HastNode) => {
    if (!projects.length) return;
    const walk = (node: HastNode) => {
      if (!node.children || (node.type === "element" && SKIP.has(node.tagName ?? ""))) return;
      node.children = node.children.flatMap((child): HastNode[] => {
        if (child.type !== "text" || !child.value) {
          walk(child);
          return [child];
        }
        return splitTickets(child.value, projects).map((part) => {
          if (typeof part === "string") return { type: "text", value: part };
          const text = child.value!.slice(part.start, part.end);
          const href = url(part.key);
          return href
            ? {
                type: "element",
                tagName: "a",
                properties: { href, dataTicket: part.key },
                children: [{ type: "text", value: text }],
              }
            : { type: "text", value: text };
        });
      });
    };
    walk(tree);
  };
}
