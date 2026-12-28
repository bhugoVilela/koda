import { describe, expect, it } from "vitest";
import {
  journalPrStates,
  hasSpecKey,
  specFile,
  arrange,
  attention,
  changedDrawer,
  drawerSwitch,
  runningPlanner,
  commonParent,
  contextLevel,
  formatTokens,
  GRAPH_SCHEMA,
  graphSummary,
  lanes,
  liveStatus,
  parseStatus,
  planActivity,
  graphActivity,
  graphErrors,
  plannerSpot,
  startCards,
  areaFrames,
  areaEdges,
  withArea,
  withoutArea,
  AREA_PAD,
  AREA_TITLE,
  PLANNER,
  PLANNER_W,
  memorySections,
  newStoryId,
  NODE_STATUSES,
  STEP_STATUSES,
  stepLabel,
  parseGraph,
  parseStoryFile,
  placeNodes,
  prDot,
  prOwners,
  findingsOwner,
  stackOwner,
  seriesOrder,
  taskRepos,
  tidyLayout,
  userInstructions,
  systemPrompt,
  ROLE_PROMPTS,
  visibleEdges,
  withoutImplied,
  workNote,
  type Area,
  type PrDot,
  type Graph,
  type GraphNode,
  type Session,
  type SessionStatus,
} from "./stories";
import { prStatesQuery, toPrState, type PrState } from "./github";
import type { PrSnapshot } from "./types";
import graphCases from "../../plan-files/graph-cases.json";

const graph = (nodes: Partial<Graph["nodes"][number]>[], edges: Graph["edges"] = []) =>
  JSON.stringify({ version: 1, nodes, edges });

describe("subtask specs", () => {
  it("live in the subtask's folder, and Koda spots one left in graph.json", () => {
    expect(specFile("search")).toBe("subtasks/search/spec.md");
    expect(hasSpecKey('{"nodes":[{"id":"a","plan" : "x"}]}')).toBe(true);
    expect(hasSpecKey('{"nodes":[{"id":"a","title":"plan"}]}')).toBe(false);
    const r = parseGraph(graph([{ id: "a", title: "A", plan: "Spec" } as never]));
    expect(r.ok && r.value.nodes[0]).not.toHaveProperty("plan");
  });
});

describe("parseGraph", () => {
  it("reads a graph, filling in defaults", () => {
    const r = parseGraph(
      graph(
        [
          { id: "a", title: "A", prs: [{ repo: "o/be", title: "Endpoint", number: 12 }] },
          { id: "b", title: "B", status: "blocked", ticket: "PAY-1" },
        ],
        [{ from: "a", to: "b" }],
      ),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.nodes[0]).toEqual({
      id: "a",
      title: "A",
      status: "todo",
      prs: [{ repo: "o/be", title: "Endpoint", number: 12 }],
    });
    expect(r.value.nodes[1]).toMatchObject({ status: "blocked", ticket: "PAY-1", prs: [] });
    expect(r.value.edges).toEqual([{ from: "a", to: "b" }]);
  });

  it("says what's wrong, in words Claude can act on", () => {
    const err = (text: string) => {
      const r = parseGraph(text);
      return r.ok ? null : r.error;
    };
    expect(err("{ nope")).toMatch(/isn't valid JSON/);
    expect(
      err(
        graph([
          { id: "a", title: "A" },
          { id: "a", title: "B" },
        ]),
      ),
    ).toMatch(/two nodes have the id "a"/);
    expect(err(graph([{ id: "a", title: "A", status: "wip" as never }]))).toMatch(/use one of todo/);
    expect(err(graph([{ id: "a", title: "A", prs: [{ repo: "be", title: "x" }] }]))).toMatch(/"owner\/repo"/);
    expect(err(graph([{ id: "a", title: "A" }], [{ from: "a", to: "zzz" }]))).toMatch(/"zzz", which isn't a node/);
    expect(err(graph([{ id: "a" }]))).toMatch(/needs a `title`/);
  });

  it("allows a planned PR without a number, and drops a null one", () => {
    const r = parseGraph(
      graph([{ id: "a", title: "A", prs: [{ repo: "o/fe", title: "Shell", number: null as never }] }]),
    );
    expect(r.ok && r.value.nodes[0].prs[0]).toEqual({ repo: "o/fe", title: "Shell" });
  });

  it("matches the schema Claude is given", () => {
    expect(GRAPH_SCHEMA.properties.nodes.items.properties.status.enum).toEqual([...NODE_STATUSES]);
    const { steps } = GRAPH_SCHEMA.properties.nodes.items.properties;
    expect(steps.items.properties.status.enum).toEqual([...STEP_STATUSES]);
  });

  // The same cases run against the koda CLI's reader (src-tauri/koda-plans), so the two agree.
  it.each(graphCases as { name: string; input: unknown; graph?: unknown; error?: string }[])(
    "shared case: $name",
    (c) => {
      const r = parseGraph(typeof c.input === "string" ? c.input : JSON.stringify(c.input));
      if (c.graph) expect(r).toEqual({ ok: true, value: c.graph });
      else expect(!r.ok && r.error.startsWith(c.error!)).toBe(true);
    },
  );
});

describe("parseStoryFile", () => {
  it("keeps what's there and ignores the rest", () => {
    expect(parseStoryFile(null)).toEqual({});
    expect(parseStoryFile("not json")).toEqual({});
    expect(parseStoryFile(JSON.stringify({ title: " Invoice drawer ", ticket: "", repos: ["o/be", 3] }))).toEqual({
      title: "Invoice drawer",
      ticket: undefined,
      repos: ["o/be"],
    });
  });
});

describe("placeNodes", () => {
  const g = (ids: string[], edges: [string, string][]): Graph => ({
    version: 1,
    nodes: ids.map((id) => ({ id, title: id, status: "todo", prs: [] })),
    edges: edges.map(([from, to]) => ({ from, to })),
  });

  it("lays out new nodes left to right in dependency order", () => {
    const p = placeNodes(
      g(
        ["a", "b", "c", "d"],
        [
          ["a", "b"],
          ["b", "c"],
          ["a", "d"],
        ],
      ),
      {},
    );
    expect(p.a.x).toBe(0);
    expect(p.b.x).toBeGreaterThan(p.a.x);
    expect(p.c.x).toBeGreaterThan(p.b.x);
    expect(p.d.x).toBe(p.b.x);
    expect(p.d.y).toBeGreaterThan(p.b.y);
  });

  it("keeps saved positions and places a new node right of what it depends on", () => {
    const p = placeNodes(g(["a", "b"], [["a", "b"]]), { a: { x: 500, y: 300 } });
    expect(p.a).toEqual({ x: 500, y: 300 });
    expect(p.b.x).toBeGreaterThan(500);
  });

  it("survives a cycle", () => {
    const p = placeNodes(
      g(
        ["a", "b"],
        [
          ["a", "b"],
          ["b", "a"],
        ],
      ),
      {},
    );
    expect(Object.keys(p).sort()).toEqual(["a", "b"]);
  });
});

describe("prDot", () => {
  const snap = (over: Partial<PrSnapshot>) =>
    ({
      key: "o/fe#7",
      title: "T",
      url: "u",
      isDraft: false,
      reviewDecision: null,
      opinions: [],
      ...over,
    }) as unknown as PrSnapshot;
  const state = (over: Partial<PrState>): PrState => ({
    key: "o/fe#7",
    title: "T",
    url: "u",
    state: "OPEN",
    isDraft: false,
    approved: false,
    changesRequested: false,
    ciState: null,
    ...over,
  });
  const pr = { repo: "o/fe", title: "x", number: 7 };

  it("tells planned, unknown, draft, in review and approved apart for followed PRs", () => {
    expect(prDot({ repo: "o/fe", title: "x" }, {}).kind).toBe("planned");
    expect(prDot(pr, {}).kind).toBe("unknown");
    expect(prDot(pr, { "o/fe#7": snap({ isDraft: true }) }).kind).toBe("draft");
    expect(prDot(pr, { "o/fe#7": snap({}) }).kind).toBe("review");
    expect(prDot(pr, { "o/fe#7": snap({ reviewDecision: "APPROVED" }) }).kind).toBe("approved");
  });

  it("uses the story's lookup for merged, closed and others' PRs", () => {
    expect(prDot(pr, {}, { "o/fe#7": state({ state: "MERGED" }) }).kind).toBe("merged");
    expect(prDot(pr, {}, { "o/fe#7": state({ state: "CLOSED" }) }).kind).toBe("closed");
    expect(prDot(pr, {}, { "o/fe#7": state({ approved: true }) }).kind).toBe("approved");
    expect(prDot(pr, {}, { "o/fe#7": state({ ciState: "FAILURE" }) })).toMatchObject({ ciFailing: true });
    // A merged PR's last CI run doesn't matter any more.
    expect(prDot(pr, {}, { "o/fe#7": state({ state: "MERGED", ciState: "FAILURE" }) })).toMatchObject({
      ciFailing: false,
    });
    // A followed PR wins: it carries threads.
    expect(prDot(pr, { "o/fe#7": snap({}) }, { "o/fe#7": state({ state: "MERGED" }) }).kind).toBe("review");
  });
});

describe("workNote", () => {
  const dots = (...kinds: PrDot["kind"][]) => kinds.map((kind) => ({ kind }) as PrDot);

  it("names the PRs still moving first, at most two kinds", () => {
    expect(workNote(dots("planned", "planned"))).toBe("2 planned");
    expect(workNote(dots("draft", "draft"))).toBe("2 drafts");
    expect(workNote(dots("merged", "review", "planned", "draft"))).toBe("1 in review · 1 draft");
    expect(workNote(dots("merged", "merged", "merged", "merged", "merged"))).toBe("5 merged");
    expect(workNote([])).toBe("");
  });
});

describe("attention", () => {
  const thread = (last: string, isResolved = false) => ({ isResolved, comments: [{ author: { login: last } }] });
  const open = (over: Partial<PrSnapshot>, ciFailing = false) =>
    ({ kind: "review", key: "o/fe#1", title: "T", url: "u", ciFailing, pr: over as PrSnapshot }) as PrDot;
  const base = { claude: null, dots: [], steps: [], me: "me" };

  it("has nothing to say about a quiet subtask", () => {
    expect(attention(base)).toEqual([]);
  });

  it("puts what needs me first, in a fixed order", () => {
    const kinds = attention({
      claude: "waiting",
      dots: [open({ reviewDecision: "CHANGES_REQUESTED", threads: [] } as never, true)],
      steps: [{ title: "Ask design", status: "blocked" }],
      me: "me",
    }).map((b) => b.kind);
    expect(kinds).toEqual(["needs-you", "ci", "changes", "blocked"]);
  });

  it("counts others' unresolved comments only", () => {
    const pr = open({ threads: [thread("ana"), thread("me"), thread("bo", true)] } as never);
    expect(attention({ ...base, dots: [pr] })).toEqual([
      { kind: "comments", label: "1", title: "1 comment to answer" },
    ]);
  });

  it("leaves blocked steps that say what they wait on to the card", () => {
    const steps = [{ title: "Ask design", status: "blocked" as const, blockedOn: "design team's answer" }];
    expect(attention({ ...base, steps })).toEqual([]);
  });

  it("tells a new reply from a Claude at work", () => {
    expect(attention({ ...base, claude: "done" }).map((b) => b.label)).toEqual(["New reply"]);
    expect(attention({ ...base, claude: "error", error: "API Error: 529" })).toEqual([
      { kind: "error", label: "Error", title: "Claude stopped on an error: API Error: 529" },
    ]);
    expect(attention({ ...base, claude: "working" })).toEqual([]);
  });
});

describe("prStatesQuery", () => {
  it("asks for every PR in one query, a repository per repo", () => {
    const q = prStatesQuery([
      { owner: "o", repo: "be", number: 1 },
      { owner: "o", repo: "fe", number: 2 },
      { owner: "o", repo: "be", number: 3 },
      { owner: "o", repo: "be", number: 3 },
    ]);
    expect(q).toContain('r0: repository(owner: "o", name: "be") { p1: pullRequest(number: 1) { ...S } p3:');
    expect(q).toContain('r1: repository(owner: "o", name: "fe") { p2:');
    expect(q.match(/pullRequest\(/g)).toHaveLength(3);
  });

  it("reads approval from reviews when the repo has no review decision", () => {
    const n = { number: 4, title: "T", url: "u", state: "OPEN", isDraft: false, reviewDecision: null };
    const approvedBy = (states: string[]) =>
      toPrState("o", "fe", { ...n, latestOpinionatedReviews: { nodes: states.map((state) => ({ state })) } }).approved;
    expect(approvedBy(["APPROVED"])).toBe(true);
    expect(approvedBy(["APPROVED", "CHANGES_REQUESTED"])).toBe(false);
    expect(toPrState("o", "fe", n).key).toBe("o/fe#4");
  });

  it("reads the PR's last commit, which Storage compares worktrees with", () => {
    expect(prStatesQuery([{ owner: "o", repo: "fe", number: 4 }])).toContain("headRefOid");
    expect(toPrState("o", "fe", { number: 4, headRefOid: "abc" }).headSha).toBe("abc");
  });
});

describe("prOwners", () => {
  const graph = (nodes: [string, { repo: string; number?: number }[]][]): Graph => ({
    version: 1,
    nodes: nodes.map(([id, prs]) => ({
      id,
      title: id.toUpperCase(),
      status: "todo",
      prs: prs.map((p) => ({ title: "t", ...p })),
    })),
    edges: [],
  });

  it("lists each subtask that lists a PR, by key in lower case", () => {
    const owners = prOwners([
      {
        id: "p1",
        title: "Plans",
        graph: graph([
          [
            "a",
            [
              { repo: "Me/App", number: 7 },
              { repo: "me/app", number: 8 },
            ],
          ],
        ]),
      },
      {
        id: "p2",
        title: "Other",
        graph: graph([
          ["b", [{ repo: "me/app", number: 7 }]],
          ["c", []],
        ]),
      },
    ]);
    expect(owners["me/app#7"]).toEqual([
      { story: "p1", plan: "Plans", node: "a", title: "A" },
      { story: "p2", plan: "Other", node: "b", title: "B" },
    ]);
    expect(owners["me/app#8"]).toHaveLength(1);
  });

  it("skips PRs that aren't opened yet, and lists a subtask once", () => {
    const owners = prOwners([
      {
        id: "p",
        title: "P",
        graph: graph([["a", [{ repo: "me/app" }, { repo: "me/app", number: 1 }, { repo: "me/app", number: 1 }]]]),
      },
    ]);
    expect(Object.keys(owners)).toEqual(["me/app#1"]);
    expect(owners["me/app#1"]).toHaveLength(1);
  });
});

describe("stackOwner", () => {
  const o = (node: string) => ({ story: "p", plan: "P", node, title: node });
  it("picks the subtask listing most of the stack, else the top PR's", () => {
    const owners = { "o/r#1": [o("a")], "o/r#2": [o("a")], "o/r#3": [o("b")] };
    expect(stackOwner(["o/r#1", "o/r#2", "o/r#3"], owners)?.node).toBe("a");
    expect(stackOwner(["o/r#1", "o/r#3"], owners)?.node).toBe("b");
    expect(stackOwner(["O/R#3"], owners)?.node).toBe("b");
    expect(stackOwner(["o/r#9"], owners)).toBeNull();
  });
});

describe("findingsOwner", () => {
  const o = (node: string) => ({ story: "p", plan: "P", node, title: node });
  const stack = ["O/r#1", "O/r#2", "O/r#3"];
  it("picks each PR's own subtask in a stack of several", () => {
    const owners = { "o/r#1": [o("a")], "o/r#2": [o("b")], "o/r#3": [o("c")] };
    expect(stack.map((key) => findingsOwner(key, stack, owners)?.node)).toEqual(["a", "b", "c"]);
  });
  it("falls back to the stack's owner for a PR no subtask lists", () => {
    const owners = { "o/r#1": [o("a")], "o/r#3": [o("c")] };
    expect(findingsOwner("O/r#2", stack, owners)?.node).toBe("c");
    expect(findingsOwner("O/r#2", stack, {})).toBeNull();
  });
  it("among several listing the PR, picks the one with most of the stack, never another", () => {
    const owners = { "o/r#1": [o("a"), o("b")], "o/r#2": [o("b"), o("c")], "o/r#3": [o("c")] };
    expect(findingsOwner("O/r#1", stack, owners)?.node).toBe("b");
  });
});

describe("helpers", () => {
  it("groups a node's PRs into lanes per repo, keeping stack order", () => {
    const l = lanes({
      id: "a",
      title: "A",
      status: "todo",
      prs: [
        { repo: "o/be", title: "1" },
        { repo: "o/fe", title: "2" },
        { repo: "o/be", title: "3" },
      ],
    });
    expect(l.map((x) => [x.repo, x.prs.map((p) => p.title)])).toEqual([
      ["o/be", ["1", "3"]],
      ["o/fe", ["2"]],
    ]);
  });

  it("sums up the graph", () => {
    const nodes = (["done", "in_review", "in_review", "todo"] as const).map((status, i) => ({
      id: String(i),
      title: "t",
      status,
      prs: [],
    }));
    expect(graphSummary({ version: 1, nodes, edges: [] })).toBe("4 subtasks · 1 done · 2 in review");
    expect(graphSummary({ version: 1, nodes: [], edges: [] })).toBe("No subtasks yet");
  });

  it("sums up the graph's PRs, and only the selected cards'", () => {
    const pr = (number?: number) => ({ repo: "o/r", title: "t", number });
    const node = (id: string, status: GraphNode["status"], prs: GraphNode["prs"]) => ({ id, title: id, status, prs });
    const graph: Graph = {
      version: 1,
      nodes: [
        node("a", "done", [pr(1), pr(2)]),
        node("b", "done", [pr(3)]),
        node("c", "in_progress", [pr(4), pr()]),
        node("d", "todo", []),
      ],
      edges: [],
      groups: [{ id: "s", title: "Series", nodes: ["b", "c"] }],
    };
    const merged = { state: "MERGED" } as PrState;
    const states = { "o/r#1": merged, "o/r#2": merged, "o/r#3": merged };
    // Followed PRs are open, whatever an older lookup said.
    const snapshots = { "o/r#3": { opinions: [] } as unknown as PrSnapshot };
    const sum = (...selected: string[]) => graphSummary(graph, snapshots, states, selected);

    expect(sum()).toBe("4 subtasks · 2 done · 1 in progress · 5 PRs, 2 merged");
    expect(sum("a", "group:s")).toBe("2 selected: 3 subtasks · 2 done · 1 in progress · 5 PRs, 2 merged");
    expect(sum("group:s", "d")).toBe("2 selected: 3 subtasks · 1 done · 1 in progress · 3 PRs");
    expect(sum("a", "d")).toBe("2 selected: 2 subtasks · 1 done · 2 PRs, 2 merged");
    expect(sum("d")).toBe("1 selected: 1 subtask");
    expect(graphSummary({ ...graph, nodes: [node("b", "todo", [pr()])] })).toBe("1 subtask · 1 PR");
  });

  it("makes folder names the native side accepts", () => {
    for (let i = 0; i < 20; i++) expect(newStoryId()).toMatch(/^[a-z0-9]{8}$/);
  });
});

describe("groups", () => {
  const nodes = ["table", "tiles", "search", "bank", "drawer"].map((id) => ({ id, title: id }));
  const edges = [
    { from: "table", to: "tiles" },
    { from: "tiles", to: "search" },
    { from: "search", to: "bank" },
    { from: "table", to: "drawer" },
    { from: "bank", to: "drawer" },
  ];
  const withGroups = (groups: unknown) => JSON.stringify({ version: 1, nodes, edges, groups });

  it("reads groups, dropping subtasks that are gone", () => {
    const r = parseGraph(withGroups([{ id: "g", title: "Page features", nodes: ["tiles", "search", "gone", "bank"] }]));
    expect(r.ok && r.value.groups).toEqual([{ id: "g", title: "Page features", nodes: ["tiles", "search", "bank"] }]);
  });

  it("refuses a subtask in two groups", () => {
    const r = parseGraph(
      withGroups([
        { id: "a", title: "", nodes: ["tiles"] },
        { id: "b", title: "", nodes: ["tiles", "search"] },
      ]),
    );
    expect(!r.ok && r.error).toMatch(/"tiles" is in two groups/);
  });

  it("draws arrows to and from the group, not within it", () => {
    const r = parseGraph(withGroups([{ id: "g", title: "", nodes: ["tiles", "search", "bank"] }]));
    if (!r.ok) throw new Error(r.error);
    // table → drawer is left out too: table → group → drawer says it.
    expect(visibleEdges(r.value)).toEqual([
      { from: "table", to: "group:g" },
      { from: "group:g", to: "drawer" },
    ]);
  });

  it("leaves out arrows another path implies", () => {
    const e = (from: string, to: string) => ({ from, to });
    expect(withoutImplied([e("a", "c"), e("a", "b"), e("b", "c"), e("c", "d"), e("a", "d")])).toEqual([
      e("a", "b"),
      e("b", "c"),
      e("c", "d"),
    ]);
    // In a cycle, dropping one arrow mustn't strand what the other led to.
    const cycle = [e("a", "b"), e("b", "a"), e("a", "c"), e("b", "c")];
    expect(withoutImplied(cycle)).toEqual([e("a", "b"), e("b", "a"), e("b", "c")]);
    expect(withoutImplied([e("x", "y"), e("x", "y")])).toEqual([e("x", "y")]);
  });

  it("orders a series by its arrows, then by where the subtasks sit", () => {
    expect(seriesOrder(["bank", "tiles", "search"], edges, {})).toEqual(["tiles", "search", "bank"]);
    const at = { a: { x: 300, y: 0 }, b: { x: 0, y: 0 }, c: { x: 0, y: 200 } };
    expect(seriesOrder(["a", "b", "c"], [], at)).toEqual(["b", "c", "a"]);
    // A cycle still gives every subtask once.
    const cycle = [
      { from: "a", to: "b" },
      { from: "b", to: "a" },
    ];
    expect(seriesOrder(["a", "b"], cycle, at).sort()).toEqual(["a", "b"]);
  });
});

describe("arrange", () => {
  const boxes = [
    { id: "a", x: 0, y: 0, w: 100, h: 40 },
    { id: "b", x: 300, y: 50, w: 200, h: 80 },
    { id: "c", x: 120, y: 200, w: 100, h: 40 },
  ];

  it("lines cards up on an edge or a centre", () => {
    expect(arrange("left", boxes)).toMatchObject({ a: { x: 0 }, b: { x: 0, y: 50 }, c: { x: 0 } });
    expect(arrange("right", boxes)).toMatchObject({ a: { x: 400 }, b: { x: 300 }, c: { x: 400 } });
    expect(arrange("center", boxes)).toMatchObject({ a: { x: 200 }, b: { x: 150 } });
    expect(arrange("bottom", boxes)).toMatchObject({ a: { y: 200 }, b: { y: 160 }, c: { y: 200 } });
    expect(arrange("middle", boxes)).toMatchObject({ a: { y: 100 }, b: { y: 80 } });
  });

  it("spaces cards evenly, keeping the outermost two", () => {
    // Left to right: a (0–100), c (120–220), b (300–500): 100 of free space, so gaps of 50.
    expect(arrange("distributeX", boxes)).toEqual({
      a: { x: 0, y: 0 },
      c: { x: 150, y: 200 },
      b: { x: 300, y: 50 },
    });
  });
});

describe("tidyLayout", () => {
  it("lays cards out left to right in dependency order, without overlaps", () => {
    const boxes = [
      { id: "a", w: 240, h: 80 },
      { id: "group:g", w: 240, h: 300 },
      { id: "c", w: 240, h: 80 },
      { id: "d", w: 240, h: 80 },
      { id: "lonely", w: 240, h: 80 },
    ];
    const p = tidyLayout(boxes, [
      { from: "a", to: "group:g" },
      { from: "group:g", to: "c" },
      { from: "a", to: "d" },
    ]);
    expect(p.a.x).toBeLessThan(p["group:g"].x);
    expect(p["group:g"].x).toBeLessThan(p.c.x);
    expect(p.a.x).toBeLessThan(p.d.x);
    const overlap = (x: (typeof boxes)[number], y: (typeof boxes)[number]) =>
      p[x.id].x < p[y.id].x + y.w &&
      p[y.id].x < p[x.id].x + x.w &&
      p[x.id].y < p[y.id].y + y.h &&
      p[y.id].y < p[x.id].y + x.h;
    for (const x of boxes) for (const y of boxes) if (x !== y) expect(overlap(x, y)).toBe(false);
  });
});

describe("node ids and memory", () => {
  it("keeps ids starting with _ for Koda", () => {
    const r = parseGraph(JSON.stringify({ version: 1, nodes: [{ id: "_plan", title: "x" }], edges: [] }));
    expect(!r.ok && r.error).toMatch(/reserved/);
  });

  it("picks sections out of memory.md, skipping empty ones", () => {
    const md =
      "# Memory\n\n## Goal\nShip it.\n\n## Where we are\n- Tab done\n- Next: hooks\n\n## Open questions\n\n## Gotchas\nNone\n";
    expect(memorySections(md, ["Where we are", "Open questions"])).toEqual([
      { heading: "Where we are", body: "- Tab done\n- Next: hooks" },
    ]);
  });
});

describe("Claude's status", () => {
  const now = 1_800_000_000_000;
  const at = (minsAgo: number) => now - minsAgo * 60_000;

  it("reads a status file", () => {
    expect(parseStatus("waiting 1800000000\n")).toEqual({ state: "waiting", at: 1_800_000_000_000 });
    expect(parseStatus("ended 1800000060 1800000000\n")).toEqual({
      state: "ended",
      at: 1_800_000_060_000,
      replied: 1_800_000_000_000,
    });
    expect(parseStatus("ended 1800000060 \n")).toEqual({ state: "ended", at: 1_800_000_060_000 });
    expect(parseStatus("bogus 1")).toBeNull();
    expect(parseStatus(null)).toBeNull();
  });

  it("reads what stopped a turn on an error", () => {
    const input = JSON.stringify({
      error: "server_error",
      last_assistant_message: 'API Error: 529 "busy"\n  Try again',
    });
    const error = 'API Error: 529 "busy" Try again';
    expect(parseStatus(`error 1800000000 ${input} \n`)).toEqual({ state: "error", at: 1_800_000_000_000, error });
    expect(parseStatus(`ended 1800000060 1800000000 error ${input}\n`)).toEqual({
      state: "ended",
      at: 1_800_000_060_000,
      replied: 1_800_000_000_000,
      error,
    });
    // Without its words, or cut short while it's written: still an error.
    expect(parseStatus("error 1800000000 \n")).toMatchObject({ state: "error", error: "" });
    expect(parseStatus('error 1800000000 {"last_assi')).toMatchObject({ state: "error", error: "" });
    const long = JSON.stringify({ last_assistant_message: "x".repeat(900) });
    expect(parseStatus(`error 1800000000 ${long}`)?.error).toHaveLength(300);
  });

  it("shows an error until it's been seen, after the conversation ends too", () => {
    const error = { state: "error" as const, at: at(5), error: "API Error" };
    expect(liveStatus(error, now)).toEqual(error);
    expect(liveStatus(error, now, at(5))).toBeNull();
    const ended = { state: "ended" as const, at: at(1), replied: at(5), error: "API Error" };
    expect(liveStatus(ended, now)).toEqual(error);
    expect(liveStatus(ended, now, at(5))).toBeNull();
    const s = (state: SessionStatus["state"]) => ({ state, at: at(1) });
    expect(planActivity({ a: error, b: s("working"), c: s("done") }, now)).toBe("error");
    expect(planActivity({ a: error, b: s("waiting") }, now)).toBe("waiting");
  });

  it("drops ended conversations and ones that went quiet mid-work", () => {
    expect(liveStatus({ state: "ended", at: at(1) }, now)).toBeNull();
    expect(liveStatus({ state: "working", at: at(7 * 60) }, now)).toBeNull();
    expect(liveStatus({ state: "done", at: at(7 * 60) }, now)?.state).toBe("done");
  });

  it("stops showing done once it's been seen, but never hides waiting", () => {
    expect(liveStatus({ state: "done", at: at(5) }, now, at(1))).toBeNull();
    expect(liveStatus({ state: "done", at: at(1) }, now, at(5))?.state).toBe("done");
    expect(liveStatus({ state: "waiting", at: at(5) }, now, at(1))?.state).toBe("waiting");
    expect(planActivity({ a: { state: "done", at: at(5) } }, now, { a: at(1) })).toBeNull();
  });

  it("keeps a reply I haven't seen after the conversation ends", () => {
    const ended = { state: "ended" as const, at: at(1), replied: at(5) };
    expect(liveStatus(ended, now)).toEqual({ state: "done", at: at(5) });
    expect(liveStatus(ended, now, at(5))).toBeNull();
    expect(planActivity({ a: ended }, now)).toBe("done");
  });

  it("adds a plan's conversations up: waiting, then working, then done", () => {
    const s = (state: "working" | "waiting" | "done" | "ended") => ({ state, at: at(1) });
    expect(planActivity({ a: s("done"), b: s("working") }, now)).toBe("working");
    expect(planActivity({ a: s("working"), b: s("waiting") }, now)).toBe("waiting");
    expect(planActivity({ a: s("ended") }, now)).toBeNull();
  });

  describe("graphActivity", () => {
    const node = (id: string): GraphNode => ({ id, title: id, status: "in_progress", prs: [] });
    const session = (id: string, rest: Partial<Session> = {}): Session => ({
      id,
      startedAt: "2026-12-14T08:00:00Z",
      lastOpenedAt: "2026-12-14T08:00:00Z",
      kind: "task",
      ...rest,
    });
    const story = (statuses: Record<string, SessionStatus>, sessions: Session[]) => ({
      graph: { version: 1 as const, nodes: [node("live")], edges: [] },
      sessions,
      statuses,
    });
    // A reply I never opened, from a conversation that has since ended.
    const unseen = { state: "ended" as const, at: at(1), replied: at(5) };

    it("leaves out removed subtasks' conversations, on the tab too", () => {
      const r = graphActivity(story({ gone: unseen }, [session("gone", { node: "removed" })]), now);
      expect(r).toEqual({ nodes: { live: null }, planner: null, plan: null });
    });

    it("says what stopped each, where an error shows", () => {
      const failed = (error: string, mins: number): SessionStatus => ({ state: "error", at: at(mins), error });
      const sessions = [
        session("old", { node: "live" }),
        session("new", { node: "live" }),
        session("gone", { node: "removed" }),
      ];
      const r = story({ old: failed("first", 9), new: failed("second", 3), gone: failed("other", 1) }, sessions);
      expect(graphActivity(r, now)).toMatchObject({ nodes: { live: "error" }, plan: "error" });
      expect(graphErrors(r, now)).toEqual({ nodes: { live: "second" }, planner: undefined, plan: "second" });
      const seen = sessions.map((s) => ({ ...s, seenAt: now }));
      expect(graphErrors({ ...r, sessions: seen }, now).nodes).toEqual({});
    });

    it("counts a live subtask's and the planner's", () => {
      const sessions = [session("t", { node: "live" }), session("p", { kind: "fresh" })];
      expect(graphActivity(story({ t: unseen }, sessions), now)).toEqual({
        nodes: { live: "done" },
        planner: null,
        plan: "done",
      });
      expect(graphActivity(story({ p: { state: "waiting", at: at(1) } }, sessions), now).plan).toBe("waiting");
    });

    it("adds the cards up as before: waiting, then working, then done", () => {
      const sessions = [
        session("t", { node: "live" }),
        session("p", { kind: "first" }),
        session("gone", { node: "x" }),
      ];
      const statuses = {
        t: { state: "working" as const, at: at(1) },
        p: unseen,
        gone: { state: "waiting" as const, at: at(1) },
      };
      expect(graphActivity(story(statuses, sessions), now)).toEqual({
        nodes: { live: "working" },
        planner: "done",
        plan: "working",
      });
    });
  });
});

describe("working on a subtask", () => {
  it("finds the folder that holds the repos, like ~/code/acme", () => {
    expect(commonParent(["/Users/me/code/acme/api", "/Users/me/code/acme/web"])).toBe("/Users/me/code/acme");
    expect(commonParent(["/Users/me/code/acme/api"])).toBe("/Users/me/code/acme");
    expect(commonParent(["/Users/me/code/a/x", "/Users/me/work/y"])).toBe("/Users/me");
  });

  it("takes a subtask's repos from its PRs, then the plan's", () => {
    expect(
      taskRepos(
        { repos: ["o/backend", "o/frontend"] },
        { id: "a", title: "A", status: "todo", prs: [{ repo: "o/frontend", title: "x" }] },
      ),
    ).toEqual(["o/frontend", "o/backend"]);
  });
});

describe("steps", () => {
  it("reads steps, with their status and commits", () => {
    const r = parseGraph(
      JSON.stringify({
        version: 1,
        nodes: [
          {
            id: "a",
            title: "A",
            steps: [{ title: "Hooks", status: "done", repo: "o/app", commits: ["a1b2c3d"] }, { title: "Gauge" }],
          },
        ],
        edges: [],
      }),
    );
    expect(r.ok && r.value.nodes[0].steps).toEqual([
      { title: "Hooks", status: "done", repo: "o/app", commits: ["a1b2c3d"] },
      { title: "Gauge", status: "todo" },
    ]);
  });

  it("says when a step's status isn't one it knows", () => {
    const r = parseGraph(
      JSON.stringify({
        version: 1,
        nodes: [{ id: "a", title: "A", steps: [{ title: "x", status: "wip" }] }],
        edges: [],
      }),
    );
    expect(!r.ok && r.error).toMatch(/use one of todo, in_progress, done, blocked$/);
  });

  it("reads a blocked step and what it waits on", () => {
    const r = parseGraph(
      JSON.stringify({
        version: 1,
        nodes: [
          {
            id: "a",
            title: "A",
            steps: [
              { title: "Ask the design team", status: "blocked", blockedOn: "design team's answer" },
              { title: "Ask design", status: "blocked", blockedOn: "" },
              { title: "Hooks", status: "in_progress" },
            ],
          },
        ],
        edges: [],
      }),
    );
    expect(r.ok && r.value.nodes[0].steps).toEqual([
      { title: "Ask the design team", status: "blocked", blockedOn: "design team's answer" },
      { title: "Ask design", status: "blocked" },
      { title: "Hooks", status: "in_progress" },
    ]);
  });

  it("says what a blocked step waits on", () => {
    expect(stepLabel({ title: "x", status: "blocked", blockedOn: "design team's answer" })).toBe(
      "blocked on design team's answer",
    );
    expect(stepLabel({ title: "x", status: "blocked" })).toBe("blocked");
    expect(stepLabel({ title: "x", status: "in_progress", blockedOn: "stale" })).toBe("in progress");
  });
});

describe("context gauge", () => {
  it("says when a conversation is getting long, and when to start fresh", () => {
    expect(contextLevel(40_000)).toBe("ok");
    expect(contextLevel(120_000)).toBe("long");
    expect(contextLevel(546_000)).toBe("fresh");
  });

  it("writes token counts short", () => {
    expect(formatTokens(142_400)).toBe("142k");
    expect(formatTokens(1_000_000)).toBe("1M");
    expect(formatTokens(1_250_000)).toBe("1.3M");
  });
});

describe("plannerSpot", () => {
  it("sits left of the first column, level with the middle of where work starts", () => {
    expect(plannerSpot([])).toEqual({ x: 0, y: 0 });
    const cards = [
      { x: 100, y: 40 },
      { x: 400, y: -20 },
      { x: 100, y: 240 },
    ];
    expect(plannerSpot(cards, [cards[0], cards[2]])).toEqual({ x: 100 - PLANNER_W - 80, y: 140 });
    expect(plannerSpot(cards)).toEqual({ x: 100 - PLANNER_W - 80, y: 110 });
  });
});

describe("startCards", () => {
  it("is every card no arrow leads into, a group as one card", () => {
    const graph = {
      version: 1 as const,
      nodes: ["a", "b", "c", "d", "e"].map((id) => ({ id, title: id, status: "todo" as const, prs: [] })),
      edges: [
        { from: "a", to: "b" },
        { from: "c", to: "d" },
      ],
      groups: [{ id: "g", title: "G", nodes: ["c", "d"] }],
    };
    expect(startCards(graph)).toEqual(["a", "e", "group:g"]);
  });
});

describe("areaEdges", () => {
  // page holds a, b and the drawer area (c, d); follow holds e; f is in no area.
  const areas = [
    { id: "page", title: "Page", nodes: ["a", "b"], areas: ["drawer"] },
    { id: "drawer", title: "Drawer", nodes: ["c"], groups: ["d"] },
    { id: "follow", title: "Follow-ups", nodes: ["e"] },
  ];
  const all = new Set(["page", "drawer", "follow"]);
  const draw = (edges: { from: string; to: string }[], framed = all) =>
    areaEdges(edges, areas, framed).map((e) => `${e.from}->${e.to}${e.links > 1 ? ` x${e.links}` : ""}`);

  it("keeps arrows inside an area as they are", () => {
    expect(draw([{ from: "a", to: "b" }])).toEqual(["a->b"]);
    expect(draw([{ from: "c", to: "group:d" }])).toEqual(["c->group:d"]);
  });

  it("attaches an arrow that leaves an area to the area", () => {
    expect(draw([{ from: "a", to: "f" }])).toEqual(["area:page->f"]);
    expect(draw([{ from: "f", to: "b" }])).toEqual(["f->area:page"]);
    expect(draw([{ from: "__planner__", to: "a" }])).toEqual(["__planner__->area:page"]);
  });

  it("uses the outermost area the other end isn't in", () => {
    // From inside the drawer to the page: the drawer owns it.
    expect(draw([{ from: "c", to: "a" }])).toEqual(["area:drawer->a"]);
    // From inside the drawer to outside the page: the page owns it.
    expect(draw([{ from: "c", to: "f" }])).toEqual(["area:page->f"]);
  });

  it("joins arrows between the same two areas into one, with how many it stands for", () => {
    expect(
      draw([
        { from: "a", to: "e" },
        { from: "b", to: "e" },
        { from: "c", to: "e" },
      ]),
    ).toEqual(["area:page->area:follow x3"]);
  });

  it("leaves areas that aren't drawn out of it", () => {
    expect(draw([{ from: "a", to: "e" }], new Set(["follow"]))).toEqual(["a->area:follow"]);
  });
});

describe("areaFrames", () => {
  const box = (id: string, x: number, y: number) => ({ id, x, y, w: 100, h: 50 });
  it("frames an area's cards and the areas inside it, outer first", () => {
    const cards = { a: box("a", 0, 0), b: box("b", 200, 100), "group:g": box("group:g", 0, 300) };
    const frames = areaFrames(
      [
        { id: "outer", title: "Outer", groups: ["g"], areas: ["inner"] },
        { id: "inner", title: "Inner", nodes: ["a", "b"] },
        { id: "unplaced", title: "Nothing placed", nodes: ["zzz"] },
      ],
      cards,
    );
    expect(frames.map((f) => [f.id, f.depth])).toEqual([
      ["outer", 0],
      ["inner", 1],
    ]);
    const [outer, inner] = frames;
    expect(inner).toMatchObject({
      x: -AREA_PAD,
      y: -AREA_PAD - AREA_TITLE,
      w: 300 + 2 * AREA_PAD,
      h: 150 + 2 * AREA_PAD + AREA_TITLE,
      cards: ["a", "b"],
    });
    expect(outer.x).toBe(inner.x - AREA_PAD);
    expect(outer.y).toBe(inner.y - AREA_PAD - AREA_TITLE);
    expect(outer.y + outer.h).toBe(350 + AREA_PAD);
    expect(outer.cards.sort()).toEqual(["a", "b", "group:g"]);
  });
});

describe("withArea and withoutArea", () => {
  const graph = (areas: Graph["areas"]): Graph => ({
    version: 1,
    nodes: ["a", "b", "c", "d", "e"].map((id) => ({ id, title: id, status: "todo", prs: [] })),
    edges: [],
    groups: [{ id: "g", title: "G", nodes: ["d", "e"] }],
    areas,
  });
  const ok = (g: Graph) => {
    const back = parseGraph(JSON.stringify(g));
    expect(back.ok ? null : back.error).toBeNull();
    return back.ok ? back.value.areas : undefined;
  };

  it("frames loose cards, a series by its card", () => {
    expect(ok(withArea(graph(undefined), ["a", "group:g"], "Backend", "backend"))).toEqual([
      { id: "backend", title: "Backend", nodes: ["a"], groups: ["g"] },
    ]);
  });

  it("takes in a whole area, and nests inside the area that held everything", () => {
    const start = graph([
      { id: "outer", title: "Outer", nodes: ["c"], groups: ["g"], areas: ["inner"] },
      { id: "inner", title: "Inner", nodes: ["a", "b"] },
    ]);
    // All of inner's cards and c, not the series: inner comes in whole, inside outer.
    expect(ok(withArea(start, ["a", "b", "c"], "New", "new"))).toEqual([
      { id: "outer", title: "Outer", groups: ["g"], areas: ["new"] },
      { id: "inner", title: "Inner", nodes: ["a", "b"] },
      { id: "new", title: "New", nodes: ["c"], areas: ["inner"] },
    ]);
    // Every card of outer: it's wrapped whole.
    expect(ok(withArea(start, ["a", "b", "c", "group:g"], "All", "all"))).toEqual([
      { id: "outer", title: "Outer", nodes: ["c"], groups: ["g"], areas: ["inner"] },
      { id: "inner", title: "Inner", nodes: ["a", "b"] },
      { id: "all", title: "All", areas: ["outer"] },
    ]);
    // Part of inner: the new area goes inside inner.
    expect(ok(withArea(start, ["a"], "Part", "part"))).toEqual([
      { id: "outer", title: "Outer", nodes: ["c"], groups: ["g"], areas: ["inner"] },
      { id: "inner", title: "Inner", nodes: ["b"], areas: ["part"] },
      { id: "part", title: "Part", nodes: ["a"] },
    ]);
  });

  it("removing an area hands what it held to the one it was in", () => {
    const start = graph([
      { id: "outer", title: "Outer", nodes: ["c"], areas: ["inner"] },
      { id: "inner", title: "Inner", nodes: ["a"], groups: ["g"] },
    ]);
    expect(ok(withoutArea(start, "inner"))).toEqual([
      { id: "outer", title: "Outer", nodes: ["c", "a"], groups: ["g"] },
    ]);
    expect(ok(withoutArea(start, "outer"))).toEqual([{ id: "inner", title: "Inner", nodes: ["a"], groups: ["g"] }]);
  });
});

describe("tidyLayout with areas", () => {
  it("keeps an area's cards together, clear of the cards outside it", () => {
    const ids = ["a", "b", "c", "d", "e", "f", "g"];
    const boxes = ids.map((id) => ({ id, w: 240, h: 80 }));
    const edges = [
      { from: "a", to: "b" },
      { from: "a", to: "c" },
      { from: "a", to: "d" },
      { from: "a", to: "f" },
      { from: "b", to: "e" },
      { from: "d", to: "e" },
      { from: "f", to: "g" },
      { from: "c", to: "g" },
    ];
    const areas = [
      { id: "outer", title: "Outer", nodes: ["d"], areas: ["inner"] },
      { id: "inner", title: "Inner", nodes: ["b", "c"] },
    ];
    const placed = tidyLayout(boxes, edges, areas);
    const cards = Object.fromEntries(ids.map((id) => [id, { id, ...placed[id], w: 240, h: 80 }]));
    const frames = areaFrames(areas, cards);
    expect(frames.map((f) => f.id)).toEqual(["outer", "inner"]);
    const overlaps = (
      f: { x: number; y: number; w: number; h: number },
      c: { x: number; y: number; w: number; h: number },
    ) => f.x < c.x + c.w && c.x < f.x + f.w && f.y < c.y + c.h && c.y < f.y + f.h;
    for (const f of frames) {
      for (const c of Object.values(cards)) {
        if (!f.cards.includes(c.id)) expect(overlaps(f, c), `${c.id} overlaps ${f.id}`).toBe(false);
      }
    }
  });
});

describe("tidyLayout lays areas out as blocks", () => {
  it("spaces areas evenly, whatever arrows run between their cards", () => {
    const ids = ["s", "a1", "a2", "b1", "c1", "c2", "c3"];
    const h: Record<string, number> = { a1: 34, a2: 34, b1: 120, c1: 80, c2: 34, c3: 80 };
    const boxes = ids.map((id) => ({ id, w: 240, h: h[id] ?? 60 }));
    const edges = [
      { from: "s", to: "a1" },
      { from: "a1", to: "a2" },
      { from: "s", to: "b1" },
      { from: "s", to: "c1" },
      { from: "c1", to: "c2" },
      { from: "c2", to: "c3" },
    ];
    const areas = [
      { id: "A", title: "A", nodes: ["a1", "a2"] },
      { id: "B", title: "B", nodes: ["b1"] },
      { id: "C", title: "C", nodes: ["c1", "c2", "c3"] },
    ];
    const placed = tidyLayout(boxes, edges, areas);
    const frames = areaFrames(areas, Object.fromEntries(boxes.map((b) => [b.id, { ...b, ...placed[b.id] }]))).sort(
      (x, y) => x.y - y.y,
    );
    const gaps = frames.slice(1).map((f, i) => f.y - (frames[i].y + frames[i].h));
    expect(gaps).toEqual([16, 16]);
    // Each area's cards start at the same place in it.
    for (const f of frames) expect(Math.min(...f.cards.map((c) => placed[c].x))).toBe(f.x + AREA_PAD);
  });

  it("starts an area right after the one it follows, not after the widest area in that column", () => {
    const wide = ["w1", "w2", "w3", "w4"];
    const boxes = ["s", ...wide, "n1", "m1"].map((id) => ({ id, w: 240, h: 60 }));
    const areas = [
      { id: "W", title: "Wide", nodes: wide },
      { id: "N", title: "Narrow", nodes: ["n1"] },
      { id: "M", title: "Next", nodes: ["m1"] },
    ];
    const edges = [
      { from: "s", to: "w1" },
      { from: "w1", to: "w2" },
      { from: "w2", to: "w3" },
      { from: "w3", to: "w4" },
      { from: "s", to: "n1" },
      { from: "n1", to: "m1" },
    ];
    const p = tidyLayout(boxes, edges, areas);
    const frames = Object.fromEntries(
      areaFrames(areas, Object.fromEntries(boxes.map((b) => [b.id, { ...b, ...p[b.id] }]))).map((f) => [f.id, f]),
    );
    // Wide and Narrow both follow s: they start at the same left edge.
    expect(frames.N.x).toBe(frames.W.x);
    // Next follows Narrow, though Wide reaches much further right.
    expect(frames.M.x).toBe(frames.N.x + frames.N.w + 24);
    expect(frames.M.x).toBeLessThan(frames.W.x + frames.W.w);
  });

  it("puts an area after the area an arrow comes from, its own cards laid out alike", () => {
    const boxes = ["s", "a1", "a2", "c1", "c2"].map((id) => ({ id, w: 240, h: 60 }));
    const areas = [
      { id: "A", title: "A", nodes: ["a1", "a2"] },
      { id: "C", title: "C", nodes: ["c1", "c2"] },
    ];
    const inC = [
      { from: "s", to: "c1" },
      { from: "c1", to: "c2" },
    ];
    const alone = tidyLayout(boxes, [{ from: "s", to: "a1" }, ...inC], areas);
    const after = tidyLayout(boxes, [{ from: "s", to: "a1" }, { from: "a2", to: "c2" }, ...inC], areas);
    const frame = (p: Record<string, { x: number; y: number }>, id: string) =>
      areaFrames(areas, Object.fromEntries(boxes.map((b) => [b.id, { ...b, ...p[b.id] }]))).find((f) => f.id === id)!;
    expect(frame(after, "C").x).toBe(frame(after, "A").x + frame(after, "A").w + 24);
    // Inside C, the cards sit as they would without the arrow from A.
    const rel = (p: Record<string, { x: number; y: number }>) => ({ x: p.c2.x - p.c1.x, y: p.c2.y - p.c1.y });
    expect(rel(after)).toEqual(rel(alone));
  });
});

describe("stable tidyLayout", () => {
  const box = (id: string) => ({ id, w: 240, h: 80 });
  type B = ReturnType<typeof box>;
  const overlap = (p: Record<string, { x: number; y: number }>, a: B, b: B) =>
    p[a.id].x < p[b.id].x + b.w &&
    p[b.id].x < p[a.id].x + a.w &&
    p[a.id].y < p[b.id].y + b.h &&
    p[b.id].y < p[a.id].y + a.h;
  const noOverlaps = (p: Record<string, { x: number; y: number }>, boxes: B[]) => {
    for (const a of boxes)
      for (const b of boxes) if (a !== b) expect(overlap(p, a, b), `${a.id} / ${b.id}`).toBe(false);
  };

  // Three areas fed from one card, so they share columns.
  const ids = ["s", "a1", "a2", "b1", "b2", "c1", "c2"];
  const boxes = ids.map(box);
  const edges = [
    { from: "s", to: "a1" },
    { from: "a1", to: "a2" },
    { from: "s", to: "b1" },
    { from: "b1", to: "b2" },
    { from: "s", to: "c1" },
    { from: "c1", to: "c2" },
  ];
  const areas = [
    { id: "A", title: "A", nodes: ["a1", "a2"] },
    { id: "B", title: "B", nodes: ["b1", "b2"] },
    { id: "C", title: "C", nodes: ["c1", "c2"] },
  ];
  const areaOrder = (p: Record<string, { x: number; y: number }>) =>
    ["A", "B", "C"].sort((x, y) => p[`${x.toLowerCase()}1`].y - p[`${y.toLowerCase()}1`].y).join("");

  it("keeps areas in the order they're in now, whatever a fresh layout would pick", () => {
    const fresh = tidyLayout(boxes, edges, areas);
    // Ask for the reverse of what a fresh layout picks.
    const want = areaOrder(fresh).split("").reverse();
    const keep: Record<string, { x: number; y: number }> = { s: { x: 0, y: 200 } };
    want.forEach((a, i) => {
      keep[`${a.toLowerCase()}1`] = { x: 300, y: i * 200 };
      keep[`${a.toLowerCase()}2`] = { x: 600, y: i * 200 };
    });
    const p = tidyLayout(boxes, edges, areas, keep);
    expect(areaOrder(p)).toBe(want.join(""));
    noOverlaps(p, boxes);
  });

  it("places a new card without moving the kept ones out of order, and stays where the cards were", () => {
    const keep = {
      s: { x: 500, y: 700 },
      c1: { x: 800, y: 500 },
      c2: { x: 1100, y: 500 },
      a1: { x: 800, y: 700 },
      a2: { x: 1100, y: 700 },
      b1: { x: 800, y: 900 },
      b2: { x: 1100, y: 900 },
    };
    const withNew = [...boxes, box("new")];
    const p = tidyLayout(withNew, [...edges, { from: "s", to: "new" }], areas, keep);
    expect(areaOrder(p)).toBe("CAB");
    expect(Math.min(...ids.map((i) => p[i].x))).toBe(500);
    expect(Math.min(...ids.map((i) => p[i].y))).toBe(500);
    noOverlaps(p, withNew);
  });

  describe("long arrows", () => {
    // Work starts at a to g, one column; k and n are in the third, and z in the last.
    const starts = ["a", "b", "c", "d", "e", "f", "g"];
    const sizes: Record<string, { w: number; h: number }> = {
      start: { w: 200, h: 66 },
      m: { w: 240, h: 116 },
      n: { w: 240, h: 87 },
    };
    const cards = ["start", ...starts, "h", "i", "j", "m", "k", "n", "z"].map((id) => ({
      id,
      ...(sizes[id] ?? { w: 240, h: 32 }),
    }));
    const arrows = [
      ...starts.map((s) => `start>${s}`),
      ...["b>h", "b>i", "b>j", "h>z", "i>z", "j>k", "k>z", "f>m", "g>m", "m>n"],
    ].map((a) => ({ from: a.split(">")[0], to: a.split(">")[1] }));
    const column = (x: number, ys: Record<string, number>) =>
      Object.fromEntries(Object.entries(ys).map(([id, y]) => [id, { x, y }]));
    const left = {
      start: { x: 0, y: 130 },
      ...column(248, { a: 0, b: 48, c: 96, d: 144, e: 192, f: 240, g: 288 }),
      ...column(536, { h: 0, i: 48, j: 96, m: 220 }),
    };
    const wanted = { ...left, ...column(824, { k: 96, n: 235 }), z: { x: 1112, y: 48 } };
    const crossed = { ...left, ...column(824, { k: 0, n: 235 }), z: { x: 1112, y: 144 } };
    type Places = Record<string, { x: number; y: number }>;
    const middle = (p: Places, id: string) => p[id].y + cards.find((c) => c.id === id)!.h / 2;

    for (const [name, keep] of Object.entries({ wanted, crossed }))
      it(`go round the cards on the side that crosses nothing, from the ${name} layout`, () => {
        const p = tidyLayout(cards, arrows, [], keep);
        // Level with what they follow: nothing is pulled away by an arrow on the wrong side.
        expect(Math.abs(middle(p, "k") - middle(p, "j"))).toBeLessThan(20);
        expect(Math.abs(middle(p, "n") - middle(p, "m"))).toBeLessThan(20);
        // The arrows from h and i to z pass above k.
        expect(p.z.y).toBeLessThan(p.k.y);
        expect(p.z.y).toBeGreaterThanOrEqual(p.h.y);
        for (const ids of [starts, ["h", "i", "j", "m"], ["k", "n"]])
          expect([...ids].sort((a, b) => p[a].y - p[b].y)).toEqual(ids);
        noOverlaps(p, cards);
        expect(tidyLayout(cards, arrows, [], p)).toEqual(p);
      });

    it("hold inside an area, which stays one block", () => {
      const inside = cards.map((c) => c.id).filter((id) => id !== "start");
      const around = [...cards, box("above"), box("below")];
      const area = [{ id: "A", title: "A", nodes: inside }];
      const keep = { ...crossed, above: { x: 248, y: -200 }, below: { x: 248, y: 500 } };
      const p = tidyLayout(
        around,
        [...arrows, { from: "start", to: "above" }, { from: "start", to: "below" }],
        area,
        keep,
      );
      expect(Math.abs(middle(p, "k") - middle(p, "j"))).toBeLessThan(20);
      expect(p.above.y + 80).toBeLessThan(Math.min(...inside.map((id) => p[id].y)));
      expect(p.below.y).toBeGreaterThan(Math.max(...inside.map((id) => p[id].y + cards.find((c) => c.id === id)!.h)));
      noOverlaps(p, around);
    });

    it("hold with a new card, which goes beside what it follows", () => {
      const withNew = [...cards, { id: "new", w: 240, h: 32 }];
      const p = tidyLayout(withNew, [...arrows, { from: "m", to: "new" }], [], crossed);
      expect(Math.abs(middle(p, "k") - middle(p, "j"))).toBeLessThan(20);
      expect(p.new.x).toBe(p.n.x);
      expect(p.new.y).toBeGreaterThan(p.k.y);
      for (const ids of [starts, ["h", "i", "j", "m"], ["k", "n"]])
        expect([...ids].sort((a, b) => p[a].y - p[b].y)).toEqual(ids);
      noOverlaps(p, withNew);
    });
  });

  // 200 layouts: about a second alone, over the default 5 s while Rust compiles alongside.
  it("keeps the order within every column on random graphs", () => {
    let seed = 7;
    const rand = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    for (let round = 0; round < 200; round++) {
      const n = 6 + Math.floor(rand() * 14);
      const ids = Array.from({ length: n }, (_, i) => `n${i}`);
      const boxes = ids.map((id) => ({ id, w: 240, h: 60 + Math.floor(rand() * 120) }));
      const edges: { from: string; to: string }[] = [];
      for (let i = 1; i < n; i++)
        for (let j = 0; j < i; j++) if (rand() < 2 / n) edges.push({ from: ids[j], to: ids[i] });
      const areas: Area[] = [];
      if (rand() < 0.5) {
        const pick = ids.filter(() => rand() < 0.3);
        if (pick.length) areas.push({ id: "x", title: "X", nodes: pick });
      }
      const keep = Object.fromEntries(ids.map((id) => [id, { x: 0, y: Math.floor(rand() * 2000) }]));
      const p = tidyLayout(boxes, edges, areas, keep);
      noOverlaps(p, boxes);
      const inArea = new Set(areas.flatMap((a) => a.nodes ?? []));
      for (const a of ids)
        for (const b of ids) {
          // Siblings sharing a column keep their order.
          if (a === b || p[a].x !== p[b].x || inArea.has(a) !== inArea.has(b)) continue;
          const mid = (id: string) => keep[id].y + boxes.find((b) => b.id === id)!.h / 2;
          if (mid(a) < mid(b)) expect(p[a].y, `round ${round}: ${a} above ${b}`).toBeLessThan(p[b].y);
        }
    }
  }, 30_000);
});

describe("the plan's drawer", () => {
  const launch = (session: string) => ({ session, prompt: null, addDirs: [], cwd: null });
  const session = (id: string, kind: Session["kind"], lastOpenedAt: string, node?: string): Session => ({
    id,
    kind,
    node,
    startedAt: "2026-12-01T10:00:00Z",
    lastOpenedAt,
  });
  const sessions = [
    session("first", "first", "2026-12-01T10:00:00Z"),
    session("fresh", "fresh", "2026-12-02T10:00:00Z"),
    session("task", "task", "2026-12-03T10:00:00Z", "a"),
  ];

  it("starts empty and shown, and keeps what a change leaves out", () => {
    expect(changedDrawer(undefined, {})).toEqual({ launch: null, ended: false, hidden: false });
    const shown = changedDrawer(undefined, { launch: launch("fresh") });
    expect(changedDrawer(shown, { hidden: true })).toEqual({ launch: launch("fresh"), ended: false, hidden: true });
    expect(changedDrawer(shown, { launch: null })).toEqual({ launch: null, ended: false, hidden: false });
  });

  it("knows when the plan's own Claude is running in it", () => {
    const drawer = (s: string | null, ended = false) => ({ launch: s ? launch(s) : null, ended, hidden: false });
    expect(runningPlanner(sessions, drawer("fresh"))?.id).toBe("fresh");
    // A task Claude's conversation, one that exited, or none: Start shows.
    expect(runningPlanner(sessions, drawer("task"))).toBeNull();
    expect(runningPlanner(sessions, drawer("fresh", true))).toBeNull();
    expect(runningPlanner(sessions, drawer(null))).toBeNull();
  });

  it("switches to a shown subtask's latest conversation only when it's open", () => {
    const all = [...sessions, session("later", "task", "2026-12-04T10:00:00Z", "a")];
    const drawer = (s: string | null, hidden = false) => ({ launch: s ? launch(s) : null, ended: false, hidden });
    expect(drawerSwitch(all, "a", drawer("fresh"))?.id).toBe("later");
    expect(drawerSwitch(all, "a", drawer("task"))?.id).toBe("later");
    expect(drawerSwitch(all, "a", drawer(null))?.id).toBe("later");
    // Closed, already showing it, or a subtask without a conversation: left as it is.
    expect(drawerSwitch(all, "a", drawer("fresh", true))).toBeNull();
    expect(drawerSwitch(all, "a", drawer("later"))).toBeNull();
    expect(drawerSwitch(all, "b", drawer("fresh"))).toBeNull();
    // On it, but Koda stopped it: opened again.
    expect(drawerSwitch(all, "a", { ...drawer("later"), ended: true, stopped: "idle" })?.id).toBe("later");
  });
  it("switches to the plan's own conversation for the Planner, unless one of them is showing", () => {
    const drawer = (s: string | null, hidden = false) => ({ launch: s ? launch(s) : null, ended: false, hidden });
    expect(drawerSwitch(sessions, PLANNER, drawer("task"))?.kind).not.toBe("task");
    expect(drawerSwitch(sessions, PLANNER, drawer("task"))).not.toBeNull();
    expect(drawerSwitch(sessions, PLANNER, drawer("task", true))).toBeNull();
    expect(drawerSwitch(sessions, PLANNER, drawer("fresh"))).toBeNull();
    expect(
      drawerSwitch(
        sessions.filter((s) => s.kind === "task"),
        PLANNER,
        drawer("task"),
      ),
    ).toBeNull();
  });
});

describe("userInstructions", () => {
  const settings = { plannerInstructions: "Grill me first.", taskInstructions: "  Tests first.\n" };
  it("gives each Claude its own, after a heading", () => {
    expect(userInstructions("planner", settings)).toMatch(/planner\) in Koda\. .*\n\nGrill me first\.$/);
    expect(userInstructions("task", settings)).toMatch(/every task Claude in Koda\. .*\n\nTests first\.$/);
  });
  it("is null for an empty field, so the launch is as before", () => {
    expect(userInstructions("planner", { ...settings, plannerInstructions: " \n " })).toBeNull();
    expect(userInstructions("task", { ...settings, taskInstructions: "" })).toBeNull();
  });
});

describe("systemPrompt", () => {
  const settings = { plannerInstructions: "Grill me first.", taskInstructions: "" };
  it("gives each Claude its role prompt, then the user's instructions", () => {
    const planner = systemPrompt("planner", settings);
    expect(planner.startsWith(ROLE_PROMPTS.planner)).toBe(true);
    expect(planner.endsWith("Grill me first.")).toBe(true);
    expect(systemPrompt("task", settings)).toBe(ROLE_PROMPTS.task);
  });
  it("keeps each role prompt short and pointing to koda help", () => {
    for (const text of Object.values(ROLE_PROMPTS)) {
      expect(text.length).toBeLessThan(3250);
      expect(text).toContain("`koda help");
    }
  });
});

describe("the journal's view of GitHub", () => {
  const graph: Graph = {
    version: 1,
    nodes: [
      {
        id: "a",
        title: "A",
        status: "in_progress" as const,
        prs: [
          { repo: "o/fe", title: "planned" },
          { repo: "o/fe", title: "followed", number: 7 },
          { repo: "o/fe", title: "looked up", number: 8 },
          { repo: "o/fe", title: "unknown", number: 9 },
        ],
      },
    ],
    edges: [],
  };
  const snap = (over: Partial<PrSnapshot>) =>
    ({ title: "Seven", state: "OPEN", reviewDecision: null, opinions: [], ...over }) as unknown as PrSnapshot;
  const st = (over: Partial<PrState>): PrState => ({
    key: "o/fe#8",
    title: "Eight",
    url: "u",
    state: "OPEN",
    isDraft: false,
    approved: false,
    changesRequested: false,
    ciState: null,
    ...over,
  });
  const states = (s7: Partial<PrSnapshot>, s8: Partial<PrState>) =>
    journalPrStates(graph, { "o/fe#7": snap(s7) }, { "o/fe#8": st(s8) }).map((p) => `${p.number} ${p.state}`);

  it("says what state each known PR is in, leaving out planned and unknown ones", () => {
    const got = journalPrStates(graph, { "o/fe#7": snap({}) }, { "o/fe#8": st({}) });
    expect(got.map(({ repo, number, title, state, subtask }) => ({ repo, number, title, state, subtask }))).toEqual([
      { repo: "o/fe", number: 7, title: "Seven", state: "open", subtask: "a" },
      { repo: "o/fe", number: 8, title: "Eight", state: "open", subtask: "a" },
    ]);
  });

  it("adds what the CLI shows, with when it was fetched", () => {
    const threads = [{ isResolved: false }, { isResolved: true }, { isResolved: false }];
    const got = journalPrStates(
      graph,
      {
        "o/fe#7": snap({ ciState: "SUCCESS", mergeable: "MERGEABLE", isDraft: false, threads } as Partial<PrSnapshot>),
      },
      { "o/fe#8": st({ ciState: "FAILURE", isDraft: true, headSha: "abc" }) },
      { polledAt: "2026-12-13T12:00:00.000Z", lookedUp: new Map([["o/fe#8", Date.parse("2026-12-13T11:00:00Z")]]) },
    );
    expect(got[0]).toMatchObject({
      ci: "SUCCESS",
      mergeable: "MERGEABLE",
      unresolved: 2,
      fetchedAt: "2026-12-13T12:00:00.000Z",
    });
    expect(got[1]).toMatchObject({ ci: "FAILURE", draft: true, head: "abc", fetchedAt: "2026-12-13T11:00:00.000Z" });
    expect(got[1].unresolved).toBeUndefined();
  });

  it("reads approvals, changes requested, merges and closes", () => {
    expect(states({ reviewDecision: "APPROVED" }, { approved: true })).toEqual(["7 approved", "8 approved"]);
    expect(states({ reviewDecision: "CHANGES_REQUESTED" }, { changesRequested: true })).toEqual([
      "7 changes_requested",
      "8 changes_requested",
    ]);
    expect(states({ state: "MERGED" }, { state: "CLOSED" })).toEqual(["7 merged", "8 closed"]);
  });
});
