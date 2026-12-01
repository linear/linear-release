import { afterEach, describe, expect, it, vi } from "vitest";
import * as log from "./log";
import { scanCommits } from "./scan";
import {
  EMPTY_SYNC_COUNTS,
  getSyncCounts,
  reportNoReferencesFound,
  SyncCounts,
  SyncResult,
  TROUBLESHOOTING_URL,
} from "./sync-result";
import { CommitContext } from "./types";

const noReferences: SyncCounts = { scannedCommitCount: 3, issueCount: 0, revertedIssueCount: 0, pullRequestCount: 0 };

describe("reportNoReferencesFound", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("warns with the GitLab fast-forward explanation on GitLab", () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    const info = vi.spyOn(log, "info").mockImplementation(() => {});

    reportNoReferencesFound(noReferences, "gitlab");

    expect(info).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("3 commits in range had no issue ID");
    expect(warn.mock.calls[0][0]).toContain("GitLab fast-forward merges");
    expect(warn.mock.calls[0][0]).toContain(TROUBLESHOOTING_URL);
  });

  it.each(["github", "bitbucket", null, undefined] as const)(
    "prints neutral info without a warning for provider %s",
    (provider) => {
      const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
      const info = vi.spyOn(log, "info").mockImplementation(() => {});

      reportNoReferencesFound(noReferences, provider);

      expect(warn).not.toHaveBeenCalled();
      expect(info).toHaveBeenCalledTimes(1);
      expect(info.mock.calls[0][0]).toContain("found in 3 commits");
      expect(info.mock.calls[0][0]).not.toMatch(/GitLab|merge request|MR/);
    },
  );

  it.each<[string, SyncCounts]>([
    ["no commits were scanned", EMPTY_SYNC_COUNTS],
    ["an issue was found", { ...noReferences, issueCount: 1 }],
    ["a reverted issue was found", { ...noReferences, revertedIssueCount: 1 }],
    ["a pull request was found", { ...noReferences, pullRequestCount: 1 }],
  ])("stays silent when %s", (_, counts) => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    const info = vi.spyOn(log, "info").mockImplementation(() => {});

    reportNoReferencesFound(counts, "gitlab");

    expect(warn).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
  });
});

describe("getSyncCounts", () => {
  it("counts a merge commit range as referenced even when feature commits have no issue ID", () => {
    const commits: CommitContext[] = [
      { sha: "f1", message: "Add charlie file" },
      { sha: "f2", message: "Tweak charlie" },
      { sha: "f3", message: "Fix typo" },
      { sha: "f4", message: "Add tests" },
      { sha: "f5", message: "Address review" },
      { sha: "m1", message: "Merge branch 'feature' into 'main'\n\nSee merge request group/project!42" },
    ];

    expect(getSyncCounts(scanCommits(commits))).toEqual({
      scannedCommitCount: 6,
      issueCount: 0,
      revertedIssueCount: 0,
      pullRequestCount: 1,
    });
  });

  it("counts issues, reverted issues and pull requests separately", () => {
    const commits: CommitContext[] = [
      { sha: "a", message: "Fixes ENG-1 (#10)" },
      { sha: "b", message: "Fixes ENG-2" },
      { sha: "c", message: 'Revert "Fixes ENG-2"' },
    ];

    expect(getSyncCounts(scanCommits(commits))).toEqual({
      scannedCommitCount: 3,
      issueCount: 1,
      revertedIssueCount: 1,
      pullRequestCount: 1,
    });
  });

  it("only counts commits that pass --include-subjects", () => {
    const commits: CommitContext[] = [
      { sha: "a", message: "chore: bump deps" },
      { sha: "b", message: "feat: Fixes ENG-1" },
    ];

    expect(getSyncCounts(scanCommits(commits, { includeSubjects: "^feat" })).scannedCommitCount).toBe(1);
  });
});

describe("sync --json shape", () => {
  it("uses the same keys for synced, dry-run and empty results", () => {
    const synced: SyncResult = {
      release: { id: "r", name: "Release 1" },
      ...getSyncCounts(scanCommits([{ sha: "a", message: "Fixes ENG-1" }])),
    };
    const dryRun: SyncResult = { release: null, ...getSyncCounts(scanCommits([{ sha: "a", message: "chore" }])) };
    const empty: SyncResult = { release: null, ...EMPTY_SYNC_COUNTS };

    const keys = (result: SyncResult) => Object.keys(JSON.parse(JSON.stringify(result))).sort();
    expect(keys(dryRun)).toEqual(keys(synced));
    expect(keys(empty)).toEqual(keys(synced));
    expect(JSON.stringify(empty)).toBe(
      '{"release":null,"scannedCommitCount":0,"issueCount":0,"revertedIssueCount":0,"pullRequestCount":0}',
    );
  });
});
