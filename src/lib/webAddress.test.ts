import { describe, expect, it } from "vitest";
import type { PanelItem } from "./store";
import { addressUrl, pageInFront, siteFor } from "./webAddress";

const search = (q: string) => `https://www.google.com/search?q=${q}`;

describe("addressUrl", () => {
  it("keeps an address with its scheme", () => {
    expect(addressUrl(" http://example.com/a?b=1#c ")).toBe("http://example.com/a?b=1#c");
    expect(addressUrl("HTTPS://Example.com")).toBe("https://example.com/");
  });

  it("assumes https without one", () => {
    expect(addressUrl("github.com/foo")).toBe("https://github.com/foo");
    expect(addressUrl("news.ycombinator.com")).toBe("https://news.ycombinator.com/");
    expect(addressUrl("example.com:8443/x")).toBe("https://example.com:8443/x");
    expect(addressUrl("example.com?q=1")).toBe("https://example.com/?q=1");
    expect(addressUrl("example.com/@me:1")).toBe("https://example.com/@me:1");
  });

  it("assumes http for localhost and IP addresses", () => {
    expect(addressUrl("localhost:3000")).toBe("http://localhost:3000/");
    expect(addressUrl("localhost")).toBe("http://localhost/");
    expect(addressUrl("app.localhost:3000/a")).toBe("http://app.localhost:3000/a");
    expect(addressUrl("127.0.0.1:8080/x")).toBe("http://127.0.0.1:8080/x");
    expect(addressUrl("[::1]:3000")).toBe("http://[::1]:3000/");
  });

  it("searches for anything else", () => {
    expect(addressUrl("tauri webview focus")).toBe(search("tauri%20webview%20focus"));
    expect(addressUrl("what is example.com")).toBe(search("what%20is%20example.com"));
    expect(addressUrl("koda")).toBe(search("koda"));
    expect(addressUrl("3.14")).toBe(search("3.14"));
    expect(addressUrl("999.1.1.1")).toBe(search("999.1.1.1"));
    expect(addressUrl("me@example.com")).toBe(search("me%40example.com"));
    expect(addressUrl("node.js")).toBe(search("node.js"));
    expect(addressUrl("javascript:alert(1)")).toBe(search("javascript%3Aalert(1)"));
    expect(addressUrl("file:///etc/passwd")).toBe(search("file%3A%2F%2F%2Fetc%2Fpasswd"));
    expect(addressUrl("https://")).toBe(search("https%3A%2F%2F"));
  });

  it("is nothing when empty", () => {
    expect(addressUrl("  ")).toBeNull();
  });
});

const BOARD = "https://acme.atlassian.net/jira/software/projects/ABC/boards/1";

describe("siteFor", () => {
  it("opens github.com and the board's site in their own views", () => {
    expect(siteFor("https://github.com/acme/api", BOARD)).toBe("github");
    expect(siteFor("https://acme.atlassian.net/browse/ABC-1", BOARD)).toBe("jira");
  });

  it("opens anything else in the web view", () => {
    expect(siteFor("https://other.atlassian.net/browse/X-1", BOARD)).toBe("web");
    expect(siteFor("https://acme.atlassian.net/browse/ABC-1", "")).toBe("web");
    expect(siteFor("http://github.com/", BOARD)).toBe("web");
    expect(siteFor("https://gist.github.com/someone/1", BOARD)).toBe("web");
    expect(siteFor("http://localhost:3000/", BOARD)).toBe("web");
  });
});

describe("pageInFront", () => {
  const at = (activeTab: string, ...stack: PanelItem[]) => ({ activeTab, panel: { open: stack.length > 0, stack } });
  const web: PanelItem = { kind: "web", url: "https://example.com/" };

  it("is the side panel's web page, or the browser tab in front", () => {
    expect(pageInFront(at("board", web), "")).toBe("panel");
    expect(pageInFront(at("browser:b1"), "")).toBe("tab");
    expect(pageInFront(at("browser:b1", web), "")).toBe("tab");
  });

  it("is neither on our own pages", () => {
    expect(pageInFront(at("board"), "")).toBeNull();
    expect(pageInFront(at("board", web, { kind: "review", key: "a/b#1" }), "")).toBeNull();
    expect(pageInFront(at("board", { kind: "jira" }), "")).toBeNull();
    expect(pageInFront(at("board", { kind: "jira" }), BOARD)).toBe("panel");
  });
});
