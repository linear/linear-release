import { extractPullRequestNumbersForCommit, isNetRevertCommit } from "./extractors";
import type { CommitContext, ResolvedRepoInfo } from "./types";
import { buildUserAgent } from "./user-agent";

/** Commits per GraphQL request; GitHub limits a query's node count, not its aliases. */
const BATCH_SIZE = 50;
/** A commit can sit in several pull requests (e.g. a branch merged into a release branch, then main). */
const PULL_REQUESTS_PER_COMMIT = 10;

const SHA_RE = /^[0-9a-f]{40}$/i;

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export type GithubPullRequestLookupOptions = {
  repoInfo: ResolvedRepoInfo;
  token: string;
  fetchImpl?: FetchLike;
};

type AssociatedPullRequestsResponse = {
  data?: {
    repository: Record<
      string,
      { associatedPullRequests?: { nodes: { number: number; merged: boolean }[] } } | null
    > | null;
  };
  errors?: { message: string }[];
};

/** The GraphQL endpoint for a GitHub host: github.com, GitHub Enterprise Cloud (*.ghe.com) or Server. */
export function githubGraphqlUrl(host: string): string {
  if (host === "github.com" || host === "www.github.com") {
    return "https://api.github.com/graphql";
  }
  if (host.endsWith(".ghe.com")) {
    return `https://api.${host}/graphql`;
  }
  return `https://${host}/api/graphql`;
}

/**
 * Asks GitHub which merged pull requests contain each commit. GitHub records this
 * whatever the merge method (merge commit, squash, rebase or fast-forward), so it
 * finds pull requests that left no number in the commit message.
 *
 * Returns commit SHA → merged pull request numbers; commits in no merged pull
 * request are left out.
 */
export async function findMergedPullRequests(
  shas: string[],
  options: GithubPullRequestLookupOptions,
): Promise<Map<string, number[]>> {
  const { repoInfo, token, fetchImpl = fetch } = options;
  if (repoInfo.provider !== "github") {
    throw new Error(`GitHub pull request lookup needs a GitHub repository; this one is on ${repoInfo.provider}`);
  }
  if (!repoInfo.owner || !repoInfo.name) {
    throw new Error("GitHub pull request lookup needs the repository owner and name from the git remote");
  }
  const valid = [...new Set(shas)].filter((sha) => SHA_RE.test(sha));
  const url = githubGraphqlUrl(repoInfo.host);
  const found = new Map<string, number[]>();

  for (let start = 0; start < valid.length; start += BATCH_SIZE) {
    const batch = valid.slice(start, start + BATCH_SIZE);
    const fields = batch
      .map(
        (sha, i) =>
          `c${i}: object(oid: "${sha}") { ... on Commit { associatedPullRequests(first: ${PULL_REQUESTS_PER_COMMIT}) { nodes { number merged } } } }`,
      )
      .join("\n");
    const query = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) {\n${fields}\n} }`;

    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "User-Agent": buildUserAgent(),
      },
      body: JSON.stringify({ query, variables: { owner: repoInfo.owner, name: repoInfo.name } }),
    });
    if (!response.ok) {
      throw new Error(`GitHub API returned ${response.status} ${response.statusText}`);
    }
    const body = (await response.json()) as AssociatedPullRequestsResponse;
    if (body.errors?.length) {
      throw new Error(`GitHub API error: ${body.errors.map((e) => e.message).join("; ")}`);
    }
    const repository = body.data?.repository;
    if (!repository) {
      throw new Error(`GitHub API found no repository ${repoInfo.owner}/${repoInfo.name}`);
    }

    batch.forEach((sha, i) => {
      const numbers = (repository[`c${i}`]?.associatedPullRequests?.nodes ?? [])
        .filter((pr) => pr.merged)
        .map((pr) => pr.number);
      if (numbers.length > 0) {
        found.set(sha, [...new Set(numbers)]);
      }
    });
  }

  return found;
}

/**
 * The scanned commits worth asking GitHub about: those whose message names no
 * pull request and that do not revert earlier work.
 */
export function commitsNeedingPullRequestLookup(commits: CommitContext[], inspectedShas: string[]): string[] {
  const inspected = new Set(inspectedShas);
  return commits
    .filter((commit) => inspected.has(commit.sha))
    .filter((commit) => extractPullRequestNumbersForCommit(commit).length === 0 && !isNetRevertCommit(commit))
    .map((commit) => commit.sha);
}
