import { type ComponentProps, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type Markdown from "react-markdown";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { openUrl, clicks } = vi.hoisted(() => ({
  openUrl: vi.fn(async () => {}),
  /** What a click on each link drawn does, by its text. */
  clicks: new Map<string, (e: unknown) => void>(),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl, revealItemInDir: vi.fn() }));
// Server rendering asks stores for a snapshot of its own, which the app's have no use for.
vi.mock("react", async (original) => ({
  ...(await original<object>()),
  useSyncExternalStore: (_: unknown, get: () => unknown) => get(),
}));
// The real one, noting its links' handlers: there's no DOM here to click in.
vi.mock("react-markdown", async (original) => {
  const { default: Real } = await original<{ default: typeof Markdown }>();
  return {
    default: (props: ComponentProps<typeof Markdown>) => {
      const A = props.components!.a as (p: object) => ReactElement<{ children: string; onClick: (e: unknown) => void }>;
      const a = (p: object) => {
        const link = A(p);
        clicks.set(String(link.props.children), link.props.onClick);
        return link;
      };
      return <Real {...props} components={{ ...props.components, a }} />;
    },
  };
});

import { Reply } from "../assistant/ui/Reply";
import { isAssistantOpen, setAssistantOpen } from "../assistant/ui/open";
import { getState, setPersisted, setRuntime } from "../lib/store";
import { Md, Ticketed } from "./common";

const board = (jiraBoardUrl: string) => setPersisted((s) => ({ ...s, settings: { ...s.settings, jiraBoardUrl } }));
const click = (text: string, metaKey = false) =>
  clicks.get(text)!({ preventDefault() {}, stopPropagation() {}, metaKey });
const TICKET = "https://acme.atlassian.net/browse/PAY-123";

// The store saves on a timer of the window's.
vi.stubGlobal("window", { setTimeout: () => 0 });

beforeEach(() => {
  clicks.clear();
  openUrl.mockClear();
  board("https://acme.atlassian.net/jira/software/c/projects/PAY/boards/12?assignee=1");
  setRuntime((r) => ({ ...r, panel: { open: false, stack: [] } }));
});

describe("ticket keys in the app's text", () => {
  it("are links in Markdown that open the ticket in the Jira view", () => {
    const html = renderToStaticMarkup(<Md>{"Fixes PAY-123, not UTF-8."}</Md>);
    expect(html).toContain(`<a href="${TICKET}" class="ticket-link"`);
    expect(html.match(/<a /g)).toHaveLength(1);
    click("PAY-123");
    expect(getState().r.panel).toEqual({ open: true, stack: [{ kind: "jira", url: TICKET }] });
    expect(openUrl).not.toHaveBeenCalled();
  });

  it("open in the browser with ⌘ held", () => {
    renderToStaticMarkup(<Md>{"PAY-123"}</Md>);
    click("PAY-123", true);
    expect(openUrl).toHaveBeenCalledWith(TICKET);
    expect(getState().r.panel.open).toBe(false);
  });

  it("are links in the assistant's replies, which close its bar to show the ticket", () => {
    const html = renderToStaticMarkup(<Reply text="Fixes PAY-123, not UTF-8." streaming={false} />);
    expect(html).toContain(`<a href="${TICKET}" class="ticket-link"`);
    expect(html.match(/<a /g)).toHaveLength(1);
    setAssistantOpen(true);
    click("PAY-123", true);
    expect(isAssistantOpen()).toBe(true);
    click("PAY-123");
    expect(isAssistantOpen()).toBe(false);
    expect(getState().r.panel).toEqual({ open: true, stack: [{ kind: "jira", url: TICKET }] });
  });

  it("are links in plain text too", () => {
    expect(renderToStaticMarkup(<Ticketed text="Fixes PAY-123" />)).toContain(
      `<a href="${TICKET}" class="ticket-link"`,
    );
  });

  it("stay text without a Jira board in Settings", () => {
    board("");
    expect(renderToStaticMarkup(<Md>PAY-123</Md>)).not.toContain("<a");
    expect(renderToStaticMarkup(<Reply text="PAY-123" streaming={false} />)).not.toContain("<a");
    expect(renderToStaticMarkup(<Ticketed text="PAY-123" />)).toBe("PAY-123");
  });
});
