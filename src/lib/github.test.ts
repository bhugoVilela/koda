import { describe, expect, it, vi } from "vitest";

vi.mock("./native", () => ({ githubToken: vi.fn(async () => "t"), reloadEnv: vi.fn(), run: vi.fn() }));
const { graphql, lastApprovalSha, myTeams, postReview, rest, searchPrs, whyUnreachable, UNREACHABLE } =
  await import("./github");
const native = await import("./native");

describe("a request that gets no answer", () => {
  const ok = () => new Response(JSON.stringify({ data: { ok: true } }), { status: 200 });
  const dropped = () => Promise.reject(new TypeError("Load failed"));

  it("tries a read once more", async () => {
    vi.useFakeTimers();
    try {
      const fetch = vi
        .fn()
        .mockImplementationOnce(dropped)
        .mockImplementation(async () => ok());
      vi.stubGlobal("fetch", fetch);
      const query = graphql("query { viewer { login } }");
      await vi.runAllTimersAsync();
      expect(await query).toEqual({ ok: true });
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("says it couldn't reach GitHub when the second try fails too", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal("fetch", vi.fn(dropped));
      const read = rest<never>("/user").catch((e: { message: string; status: number }) => e);
      await vi.runAllTimersAsync();
      const e = await read;
      expect(e.message).toBe("Couldn't reach GitHub (Load failed)");
      expect(e.status).toBe(UNREACHABLE);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("doesn't send a post or a mutation twice", async () => {
    const fetch = vi.fn(dropped);
    vi.stubGlobal("fetch", fetch);
    try {
      await expect(
        postReview("o", "r", 1, { commitId: "a", event: "COMMENT", body: "", comments: [] }),
      ).rejects.toThrow("Couldn't reach GitHub");
      await expect(graphql("mutation { x }")).rejects.toThrow("Couldn't reach GitHub");
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("asks gh why", async () => {
    const run = vi.mocked(native.run);
    run.mockResolvedValueOnce({
      code: 1,
      stdout: "",
      stderr: "error connecting to api.github.com\ndial tcp: lookup api.github.com: no such host\n",
    });
    expect(await whyUnreachable()).toBe(
      "Couldn't reach GitHub. gh says: dial tcp: lookup api.github.com: no such host",
    );
    run.mockResolvedValueOnce({ code: 0, stdout: "", stderr: "" });
    expect(await whyUnreachable()).toMatch(/dropped for a moment/);
  });
});

describe("lastApprovalSha", () => {
  const dismissed = new Map([
    ["r2", "APPROVED"],
    ["r4", "CHANGES_REQUESTED"],
  ]);

  it("counts a dismissed approval as an approval", () => {
    expect(lastApprovalSha([{ id: "r2", state: "DISMISSED", sha: "aaa" }], dismissed)).toBe("aaa");
  });

  it("uses the latest opinion; comments don't change it", () => {
    expect(
      lastApprovalSha(
        [
          { id: "r1", state: "APPROVED", sha: "a1" },
          { id: "r2", state: "DISMISSED", sha: "a2" },
          { id: "r3", state: "COMMENTED", sha: "a3" },
        ],
        dismissed,
      ),
    ).toBe("a2");
  });

  it("is null when my latest opinion asked for changes", () => {
    expect(
      lastApprovalSha(
        [
          { id: "r1", state: "APPROVED", sha: "a1" },
          { id: "r4", state: "DISMISSED", sha: "a4" },
        ],
        dismissed,
      ),
    ).toBeNull();
    expect(lastApprovalSha([{ id: "r9", state: "COMMENTED", sha: "x" }], dismissed)).toBeNull();
  });
});

describe("team review requests", () => {
  const node = {
    id: "PR_1",
    number: 1,
    title: "Add thing",
    url: "https://github.com/acme/api/pull/1",
    state: "OPEN",
    isDraft: false,
    createdAt: "2026-11-01T00:00:00Z",
    updatedAt: "2026-11-02T00:00:00Z",
    headRefOid: "aaa",
    headRefName: "feat",
    baseRefName: "main",
    repository: { name: "api", owner: { login: "acme" } },
    author: { login: "alice", __typename: "User" },
    reviewRequests: {
      nodes: [
        { requestedReviewer: { __typename: "Team", combinedSlug: "acme/Backend" } },
        { requestedReviewer: { __typename: "Team", combinedSlug: "acme/frontend" } },
        { requestedReviewer: { __typename: "User", login: "bob" } },
      ],
    },
    timelineItems: {
      nodes: [
        { __typename: "ReviewRequestedEvent", createdAt: "2026-11-01T00:00:00Z", requestedReviewer: { login: "bob" } },
        {
          __typename: "ReviewRequestedEvent",
          createdAt: "2026-11-03T00:00:00Z",
          requestedReviewer: { combinedSlug: "acme/backend" },
        },
        {
          __typename: "ReviewRequestedEvent",
          createdAt: "2026-11-04T00:00:00Z",
          requestedReviewer: { combinedSlug: "acme/frontend" },
        },
      ],
    },
  };
  const answer = (data: unknown) => new Response(JSON.stringify(data), { status: 200 });

  it("counts a request of a team I'm in as a request of me", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
      answer({ data: { requested: { nodes: [node] }, reviewed: { nodes: [] } } }),
    );
    vi.stubGlobal("fetch", fetch);
    try {
      const [pr] = await searchPrs("me", [], ["acme/backend"]);
      expect(pr.requestedUsers).toEqual(["bob"]);
      expect(pr.myTeamRequests).toEqual(["acme/Backend"]);
      expect(pr.myRequestAt).toBe("2026-11-03T00:00:00Z");
      const { query } = JSON.parse(String(fetch.mock.calls[0][1].body));
      expect(query).toContain("review-requested:@me");
      expect(query).not.toContain("user-review-requested");

      const [none] = await searchPrs("me", []);
      expect(none.myTeamRequests).toEqual([]);
      expect(none.myRequestAt).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("lists my teams across pages", async () => {
    const team = (i: number) => ({ slug: `t${i}`, organization: { login: "acme" } });
    const fetch = vi
      .fn()
      .mockImplementationOnce(async () => answer(Array.from({ length: 100 }, (_, i) => team(i))))
      .mockImplementationOnce(async () => answer([team(100)]));
    vi.stubGlobal("fetch", fetch);
    try {
      const teams = await myTeams();
      expect(teams).toHaveLength(101);
      expect(teams.at(-1)).toBe("acme/t100");
      expect(fetch.mock.calls.map((c) => c[0])).toEqual([
        "https://api.github.com/user/teams?per_page=100&page=1",
        "https://api.github.com/user/teams?per_page=100&page=2",
      ]);
      // Read at most hourly.
      await myTeams();
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
