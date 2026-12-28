/** What's typed in an address field (⌘L, or a web page's address in its head): the page it means, and where it opens. */

import type { Site } from "./native";
import { siteOf } from "./panelHistory";
import type { Runtime } from "./store";
import { jiraSprintUrl } from "./text";

const LABEL = "[\\p{L}\\p{N}](?:[\\p{L}\\p{N}-]*[\\p{L}\\p{N}])?";
/** example.com, with a last part that isn't a number (3.14 isn't an address). */
const DOMAIN = new RegExp(`^(?:${LABEL}\\.)+(?:\\p{L}{2,}|xn--[a-z0-9-]+)$`, "iu");
/** Names of code things people search for: none of these is a top-level domain. */
const CODE_NAME = /\.(js|jsx|ts|tsx|css|html|json|yml|yaml|toml|txt)$/i;

const isIp = (host: string) =>
  /^\[[0-9a-f:.]+\]$/i.test(host) || (/^\d+(\.\d+){3}$/.test(host) && host.split(".").every((n) => Number(n) <= 255));
const isLocal = (host: string) => /^([\w-]+\.)*localhost$/i.test(host) || isIp(host);

function parsed(url: string): string | null {
  try {
    return new URL(url).toString();
  } catch {
    return null;
  }
}

/**
 * The page typed text means: an http(s) address as it is, one without a scheme with https (http for localhost and IP
 * addresses), and a Google search for anything else. Null when it's empty.
 */
export function addressUrl(typed: string): string | null {
  const text = typed.trim();
  if (!text) return null;
  return asAddress(text) ?? `https://www.google.com/search?q=${encodeURIComponent(text)}`;
}

function asAddress(text: string): string | null {
  if (/^https?:\/\//i.test(text)) return parsed(text);
  if (/\s/.test(text)) return null;
  const [, host, port, rest] = /^(\[[^\]]*\]|[^/?#:@]+)(:\d+)?([/?#].*)?$/.exec(text) ?? [];
  if (!host) return null;
  if (isLocal(host)) return parsed(`http://${text}`);
  if (!DOMAIN.test(host) || (!port && !rest && CODE_NAME.test(host))) return null;
  return parsed(`https://${text}`);
}

/** The side panel web view a page opens in: github.com in GitHub's, the Jira board's site in Jira's (both signed in). */
export function siteFor(url: string, jiraBoardUrl: string): Site {
  const { origin } = new URL(url);
  if (origin === "https://github.com") return "github";
  const board = jiraSprintUrl(jiraBoardUrl);
  return board && new URL(board).origin === origin ? "jira" : "web";
}

/** A web page whose address can be edited in its head: the side panel's, or the browser tab in front. */
export type AddressAt = "panel" | "tab";

/**
 * The web page in front, for ⌘L: as for ⌘W, a browser tab in front goes before the side panel. Null when neither
 * shows one (Jira without a board has no page).
 */
export function pageInFront(r: Pick<Runtime, "panel" | "activeTab">, jiraBoardUrl: string): AddressAt | null {
  if (r.activeTab.startsWith("browser:")) return "tab";
  const top = r.panel.open ? r.panel.stack.at(-1) : undefined;
  if (!siteOf(top) || (top?.kind === "jira" && !top.url && !jiraSprintUrl(jiraBoardUrl))) return null;
  return "panel";
}
