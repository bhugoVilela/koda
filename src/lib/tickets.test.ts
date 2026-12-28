import { describe, expect, it } from "vitest";
import { boardProject, findTicketKeys, type HastNode, rehypeTickets, splitTickets, ticketProjects } from "./tickets";

const keys = (text: string, projects = ["AB", "PAY"]) => findTicketKeys(text, projects).map((m) => m.key);
const matched = (text: string, projects = ["AB", "PAY"]) =>
  findTicketKeys(text, projects).map((m) => text.slice(m.start, m.end));

describe("findTicketKeys", () => {
  it("finds keys of known projects", () => {
    expect(keys("Fixes AB-1234 and PAY-7.")).toEqual(["AB-1234", "PAY-7"]);
    expect(keys("AB-1")).toEqual(["AB-1"]);
  });

  it("takes a # prefix into the link", () => {
    expect(matched("see #AB-1234, then AB-99")).toEqual(["#AB-1234", "AB-99"]);
    expect(keys("(#AB-12)")).toEqual(["AB-12"]);
  });

  it("ignores keys inside words, paths and longer keys", () => {
    expect(keys("XAB-12 AB-12a AB-12-fix foo#AB-1 AB_1-2")).toEqual([]);
    expect(keys("https://acme.atlassian.net/browse/AB-12")).toEqual([]);
    expect(keys("feat/AB-12/thing notes.AB-3 AB-4.md")).toEqual([]);
    expect(keys("ab-12")).toEqual([]);
  });

  it("ignores projects Koda doesn't know", () => {
    expect(keys("UTF-8, SHA-256, ISO-8601 and ABC-123")).toEqual([]);
    expect(keys("AB-1", [])).toEqual([]);
  });

  it("ends a key at punctuation", () => {
    expect(keys("AB-1. AB-2, AB-3: AB-4) [AB-5] `AB-6`")).toEqual(["AB-1", "AB-2", "AB-3", "AB-4", "AB-5", "AB-6"]);
  });
});

describe("splitTickets", () => {
  it("splits text around the keys", () => {
    expect(splitTickets("a #AB-1 b", ["AB"])).toEqual(["a ", { start: 2, end: 7, key: "AB-1" }, " b"]);
    expect(splitTickets("nothing here", ["AB"])).toEqual(["nothing here"]);
  });
});

describe("ticketProjects", () => {
  const board = "https://acme.atlassian.net/jira/software/c/projects/AB/boards/12";

  it("takes the board's project and every plan's and subtask's ticket", () => {
    const stories = { a: { ticket: "PAY-1" }, b: {} };
    const graphs = [{ nodes: [{ ticket: "OPS-3" }, { ticket: "AB-9" }, {}] }] as never;
    expect(ticketProjects(board, stories, graphs)).toEqual(["AB", "OPS", "PAY"]);
  });

  it("is empty without a Jira board in Settings", () => {
    expect(ticketProjects("", { a: { ticket: "PAY-1" } }, [])).toEqual([]);
  });

  it("ignores tickets that aren't keys", () => {
    expect(ticketProjects(board, { a: { ticket: "not a key" } }, [])).toEqual(["AB"]);
  });
});

describe("boardProject", () => {
  it("reads the project from a board URL", () => {
    expect(boardProject("https://acme.atlassian.net/jira/software/c/projects/AB/boards/12")).toBe("AB");
    expect(boardProject("https://acme.atlassian.net/jira/software/projects/pay/boards/3/backlog")).toBe("PAY");
    expect(boardProject("https://acme.atlassian.net/secure/RapidBoard.jspa?rapidView=1&projectKey=OPS")).toBe("OPS");
    expect(boardProject("https://acme.atlassian.net/jira/your-work")).toBeNull();
    expect(boardProject("nonsense")).toBeNull();
  });
});

describe("rehypeTickets", () => {
  const text = (value: string): HastNode => ({ type: "text", value });
  const el = (tagName: string, ...children: HastNode[]): HastNode => ({
    type: "element",
    tagName,
    properties: {},
    children,
  });

  it("links keys in text, not in links or code blocks", () => {
    const tree: HastNode & { children: HastNode[] } = {
      type: "root",
      children: [el("p", text("See #AB-1 now")), el("a", text("AB-2")), el("pre", el("code", text("AB-3")))],
    };
    rehypeTickets(["AB"], (k) => `https://j/browse/${k}`)()(tree);
    expect(tree.children[0]).toEqual(
      el(
        "p",
        text("See "),
        {
          type: "element",
          tagName: "a",
          properties: { href: "https://j/browse/AB-1", dataTicket: "AB-1" },
          children: [text("#AB-1")],
        },
        text(" now"),
      ),
    );
    expect(tree.children[1]).toEqual(el("a", text("AB-2")));
    expect(tree.children[2]).toEqual(el("pre", el("code", text("AB-3"))));
  });
});
