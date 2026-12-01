import { info, warn } from "./log";
import { DebugSink, IssueReference, RepositoryProvider } from "./types";
import { pluralize } from "./util";

export const TROUBLESHOOTING_URL = "https://github.com/linear/linear-release#troubleshooting";

export type ReleaseSummary = { id: string; name: string; version?: string; url?: string };

/** Counts reported by `sync --json`, so CI can tell whether commits were scanned and references found. */
export type SyncCounts = {
  /** Commits inspected after path and --include-subjects filtering. */
  scannedCommitCount: number;
  /** Issues linked to the release. */
  issueCount: number;
  /** Issues whose last reference in the range was a revert. */
  revertedIssueCount: number;
  /** Pull request / merge request numbers found in the range. */
  pullRequestCount: number;
};

export type SyncResult = { release: ReleaseSummary | null } & SyncCounts;

export const EMPTY_SYNC_COUNTS: SyncCounts = {
  scannedCommitCount: 0,
  issueCount: 0,
  revertedIssueCount: 0,
  pullRequestCount: 0,
};

export function getSyncCounts(scan: {
  issueReferences: IssueReference[];
  revertedIssueReferences: IssueReference[];
  prNumbers: number[];
  debugSink: DebugSink;
}): SyncCounts {
  return {
    scannedCommitCount: scan.debugSink.inspectedShas.length,
    issueCount: scan.issueReferences.length,
    revertedIssueCount: scan.revertedIssueReferences.length,
    pullRequestCount: scan.prNumbers.length,
  };
}

/**
 * When a sync scanned commits but found no references at all, explain why. The GitLab-specific
 * explanation (fast-forward merges, custom merge commit templates) is a warning because it
 * usually means a misconfigured project; on other providers unreferenced commits are normal
 * (chores, docs, bots), so they get a neutral info line instead of a CI annotation.
 */
export function reportNoReferencesFound(counts: SyncCounts, provider: RepositoryProvider | null | undefined) {
  const { scannedCommitCount, issueCount, revertedIssueCount, pullRequestCount } = counts;
  if (scannedCommitCount === 0 || issueCount > 0 || revertedIssueCount > 0 || pullRequestCount > 0) return;
  const commits = `${scannedCommitCount} ${pluralize(scannedCommitCount, "commit")}`;
  if (provider === "gitlab") {
    warn(
      `${commits} in range had no issue ID, branch reference or MR reference, so no issues were linked. If you use GitLab fast-forward merges or a custom merge commit template, issues linked only through MR descriptions can't be detected. See ${TROUBLESHOOTING_URL}`,
    );
  } else {
    info(`No issue IDs, branch references or pull request references found in ${commits}. See ${TROUBLESHOOTING_URL}`);
  }
}
