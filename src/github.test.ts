import { describe, expect, it } from "vitest";
import { commitsNeedingPullRequestLookup, findMergedPullRequests, githubGraphqlUrl } from "./github";
import type { CommitContext, ResolvedRepoInfo } from "./types";

const repoInfo: ResolvedRepoInfo = {
  owner: "acme",
  name: "app",
  host: "github.com",
  url: "https://github.com/acme/app",
  provider: "github",
};

const sha = (n: number) => n.toString(16).padStart(40, "0");

type Node = { number: number; merged: boolean };

/** A GitHub GraphQL stand-in that answers from a table of commit → pull requests. */
function fakeGithub(table: Record<string, Node[]>) {
  const requests: { url: string; init: RequestInit; query: string }[] = [];
  const fetchImpl = async (url: string, init: RequestInit) => {
    const { query } = JSON.parse(init.body as string) as { query: string };
    requests.push({ url, init, query });
    const repository: Record<string, unknown> = {};
    for (const [, alias, oid] of query.matchAll(/(c\d+): object\(oid: "([0-9a-f]+)"\)/g)) {
      repository[alias] = table[oid] ? { associatedPullRequests: { nodes: table[oid] } } : null;
    }
    return new Response(JSON.stringify({ data: { repository } }), { status: 200 });
  };
  return { fetchImpl, requests };
}

describe("githubGraphqlUrl", () => {
  it("uses api.github.com for github.com", () => {
    expect(githubGraphqlUrl("github.com")).toBe("https://api.github.com/graphql");
  });

  it("uses the api subdomain for GitHub Enterprise Cloud", () => {
    expect(githubGraphqlUrl("acme.ghe.com")).toBe("https://api.acme.ghe.com/graphql");
  });

  it("uses /api/graphql on GitHub Enterprise Server", () => {
    expect(githubGraphqlUrl("git.acme.internal")).toBe("https://git.acme.internal/api/graphql");
  });
});

describe("findMergedPullRequests", () => {
  it("returns the merged pull requests of each commit and skips unmerged ones", async () => {
    const { fetchImpl, requests } = fakeGithub({
      [sha(1)]: [{ number: 42, merged: true }],
      [sha(2)]: [
        { number: 43, merged: false },
        { number: 44, merged: true },
      ],
      [sha(3)]: [{ number: 45, merged: false }],
    });

    const found = await findMergedPullRequests([sha(1), sha(2), sha(3), sha(4)], { repoInfo, token: "t", fetchImpl });

    expect(Object.fromEntries(found)).toEqual({ [sha(1)]: [42], [sha(2)]: [44] });
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe("https://api.github.com/graphql");
    expect((requests[0].init.headers as Record<string, string>).Authorization).toBe("Bearer t");
  });

  it("asks about at most 50 commits per request", async () => {
    const shas = Array.from({ length: 120 }, (_, i) => sha(i + 1));
    const { fetchImpl, requests } = fakeGithub(
      Object.fromEntries(shas.map((s, i) => [s, [{ number: i + 1, merged: true }]])),
    );

    const found = await findMergedPullRequests(shas, { repoInfo, token: "t", fetchImpl });

    expect(requests).toHaveLength(3);
    expect(found.size).toBe(120);
  });

  it("never puts anything but a full commit SHA into the query", async () => {
    const { fetchImpl, requests } = fakeGithub({});

    await findMergedPullRequests(['abc") { evil }', sha(1)], { repoInfo, token: "t", fetchImpl });

    expect(requests[0].query).not.toContain("evil");
    expect(requests[0].query).toContain(sha(1));
  });

  it("reports GraphQL errors", async () => {
    const fetchImpl = async () =>
      new Response(JSON.stringify({ errors: [{ message: "Bad credentials" }] }), { status: 200 });

    await expect(findMergedPullRequests([sha(1)], { repoInfo, token: "t", fetchImpl })).rejects.toThrow(
      "Bad credentials",
    );
  });

  it("reports HTTP errors", async () => {
    const fetchImpl = async () => new Response("", { status: 401, statusText: "Unauthorized" });

    await expect(findMergedPullRequests([sha(1)], { repoInfo, token: "t", fetchImpl })).rejects.toThrow("401");
  });

  it("refuses repositories that are not on GitHub", async () => {
    const { fetchImpl } = fakeGithub({});

    await expect(
      findMergedPullRequests([sha(1)], { repoInfo: { ...repoInfo, provider: "gitlab" }, token: "t", fetchImpl }),
    ).rejects.toThrow("GitHub repository");
  });
});

describe("commitsNeedingPullRequestLookup", () => {
  it("picks inspected commits whose message names no pull request and that are not reverts", () => {
    const commits: CommitContext[] = [
      { sha: "a", message: "Fix the parser" },
      { sha: "b", message: "Merge pull request #12 from acme/fix" },
      { sha: "c", message: "Add retries (#13)" },
      { sha: "d", message: 'Revert "Fix the parser"' },
      { sha: "e", message: "Skipped by --include-subjects" },
      { sha: "f", message: 'Revert "Revert "Fix the parser""' },
    ];

    expect(commitsNeedingPullRequestLookup(commits, ["a", "b", "c", "d", "f"])).toEqual(["a", "f"]);
  });
});
