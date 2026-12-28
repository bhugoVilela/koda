/**
 * Where a link clicked in a terminal or in the app's text opens: http(s) pages
 * in the side panel (`siteFor` says in which view), and everything else, or
 * any link ⌘-clicked, in the system's own app (the browser for web pages).
 * Null for what isn't a full URL, such as a relative link in a repo's file.
 */
export function linkTarget(uri: string, systemBrowser: boolean): "panel" | "system" | null {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return null;
  }
  return !systemBrowser && /^https?:$/.test(url.protocol) ? "panel" : "system";
}
