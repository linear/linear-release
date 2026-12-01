import {
  extractLinearIssueIdentifiersForCommit,
  extractPullRequestNumbersForCommit,
  extractRevertedIssueIdentifiersForCommit,
  getCommitSubject,
  getEffectiveSubject,
} from "./extractors";
import { verbose, warn } from "./log";
import { CommitContext, DebugSink, IssueReference, PullRequestSource } from "./types";

export type ScanOptions = {
  includePaths?: string[] | null;
  includeSubjects?: string | null;
  issuePattern?: string | null;
};

/**
 * Scan commits and produce added/reverted issue references using last-write-wins.
 * Expects commits in chronological order (oldest first). The caller must reverse
 * git log output before passing it here.
 */
export function scanCommits(
  commits: CommitContext[],
  options: ScanOptions = {},
): {
  issueReferences: IssueReference[];
  revertedIssueReferences: IssueReference[];
  prNumbers: number[];
  /** Inspected commits that yielded no issue identifier (added or reverted) and no PR/MR number. */
  unreferencedCommits: CommitContext[];
  debugSink: DebugSink;
} {
  const { includePaths = null, includeSubjects = null, issuePattern = null } = options;
  const subjectRegex = includeSubjects ? new RegExp(includeSubjects) : null;
  const issuePatternRegex = issuePattern ? new RegExp(issuePattern, "gi") : null;
  const issuePatternSubjectRegex = issuePattern ? new RegExp(issuePattern, "i") : null;
  let issuePatternMatchedSubject = false;
  let issuePatternExtractedIdentifier = false;
  const lastAction = new Map<string, "added" | "reverted">();
  const addedRefs = new Map<string, IssueReference>();
  const revertedRefs = new Map<string, IssueReference>();

  const prNumbersSet = new Set<number>();
  const unreferencedCommits: CommitContext[] = [];
  const debugSink: DebugSink = {
    inspectedShas: [],
    issues: {},
    revertedIssues: {},
    pullRequests: [],
    includePaths,
    includeSubjects,
    issuePattern,
  };

  for (const commit of commits) {
    if (subjectRegex) {
      const subject = getEffectiveSubject(commit.message);
      if (!subjectRegex.test(subject)) {
        verbose(`Skipping commit ${commit.sha} — subject does not match --include-subjects`);
        continue;
      }
    }

    debugSink.inspectedShas.push(commit.sha);
    let hasReference = false;

    if (issuePatternSubjectRegex?.test(getEffectiveSubject(commit.message))) {
      issuePatternMatchedSubject = true;
    }

    for (const { identifier, source } of extractRevertedIssueIdentifiersForCommit(commit)) {
      if (!debugSink.revertedIssues[identifier]) {
        debugSink.revertedIssues[identifier] = [];
      }
      debugSink.revertedIssues[identifier].push({
        sha: commit.sha,
        source,
        value: source === "branch_name" ? (commit.branchName ?? "") : (commit.message ?? ""),
      });

      hasReference = true;
      lastAction.set(identifier, "reverted");
      revertedRefs.set(identifier, { identifier, commitSha: commit.sha });
      verbose(`Detected reverted issue key ${identifier} from commit ${commit.sha}`);
    }

    for (const { identifier, source } of extractLinearIssueIdentifiersForCommit(commit, {
      issuePattern: issuePatternRegex,
    })) {
      if (source === "issue_pattern") {
        issuePatternExtractedIdentifier = true;
      }
      if (!debugSink.issues[identifier]) {
        debugSink.issues[identifier] = [];
      }
      debugSink.issues[identifier].push({
        sha: commit.sha,
        source,
        value: source === "branch_name" ? (commit.branchName ?? "") : (commit.message ?? ""),
      });

      hasReference = true;
      lastAction.set(identifier, "added");
      addedRefs.set(identifier, { identifier, commitSha: commit.sha });
      verbose(
        `Detected issue key ${identifier} from ${source === "branch_name" ? `branch "${commit.branchName}"` : `message "${commit.message}"`}`,
      );
    }

    for (const prNumber of extractPullRequestNumbersForCommit(commit)) {
      hasReference = true;
      if (!prNumbersSet.has(prNumber)) {
        prNumbersSet.add(prNumber);
        const prSource: PullRequestSource = {
          sha: commit.sha,
          number: prNumber,
          value: commit.message ?? "",
        };
        debugSink.pullRequests.push(prSource);
        verbose(`Found pull request number ${prNumber} in commit ${commit.sha}`);
      }
    }

    if (!hasReference) {
      unreferencedCommits.push(commit);
      verbose(`No reference found in commit ${commit.sha.slice(0, 7)}: ${getCommitSubject(commit.message)}`);
    }
  }

  if (issuePattern && issuePatternMatchedSubject && !issuePatternExtractedIdentifier) {
    warn(
      "--issue-pattern matched commit subjects but group 1 never contained a valid identifier like ENG-123; likely the capture groups are misplaced.",
    );
  }

  const issueReferences: IssueReference[] = [];
  const revertedIssueReferences: IssueReference[] = [];
  for (const [identifier, action] of lastAction) {
    if (action === "added") {
      issueReferences.push(addedRefs.get(identifier)!);
    } else {
      revertedIssueReferences.push(revertedRefs.get(identifier)!);
    }
  }

  return {
    issueReferences,
    revertedIssueReferences,
    prNumbers: Array.from(prNumbersSet),
    unreferencedCommits,
    debugSink,
  };
}
