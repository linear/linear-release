import { describe, expect, it, vi } from "vitest";
import { extractBranchNameFromMergeMessage } from "./git";
import * as log from "./log";
import { scanCommits } from "./scan";
import { CommitContext } from "./types";

function ids(refs: { identifier: string }[]): string[] {
  return refs.map((r) => r.identifier).sort();
}

describe("scanCommits", () => {
  describe("add → revert → re-add chain", () => {
    // Oldest first, as scanCommits expects
    const commits: CommitContext[] = [
      { sha: "a1", message: "Add TEST variable to .env.example" },
      {
        sha: "a2",
        branchName: "romain/bac-39",
        message: "Merge pull request #571 from org/romain/bac-39 Add TEST variable",
      },
      { sha: "r1", message: 'Revert "Add TEST variable to .env.example"' },
      {
        sha: "r2",
        branchName: "revert-571-romain/bac-39",
        message: 'Merge pull request #572 from org/revert-571-romain/bac-39 Revert "Add TEST variable"',
      },
      {
        sha: "ra1",
        message: 'Revert "Revert "Add TEST variable to .env.example""',
      },
      {
        sha: "ra2",
        branchName: "revert-572-revert-571-romain/bac-39",
        message: "Merge pull request #573 from org/revert-572-revert-571-romain/bac-39 Custom name",
      },
    ];

    it("adds identifier when last action is re-add", () => {
      const result = scanCommits(commits, {});
      expect(ids(result.issueReferences)).toEqual(["BAC-39"]);
      expect(ids(result.revertedIssueReferences)).toEqual([]);
    });

    it("adds identifier when only add commits are present", () => {
      const result = scanCommits(commits.slice(0, 2), {});
      expect(ids(result.issueReferences)).toEqual(["BAC-39"]);
      expect(ids(result.revertedIssueReferences)).toEqual([]);
    });

    it("reverts identifier when add is followed by revert", () => {
      const result = scanCommits(commits.slice(0, 4), {});
      expect(ids(result.issueReferences)).toEqual([]);
      expect(ids(result.revertedIssueReferences)).toEqual(["BAC-39"]);
    });
  });

  describe("squash revert with magic word in message", () => {
    it("reverts identifier extracted from unwrapped message via magic word", () => {
      const commits: CommitContext[] = [
        {
          sha: "a1",
          message: "Fixes DRIVE-320: memory leak in background location service",
        },
        {
          sha: "r1",
          message: 'Revert "Fixes DRIVE-320: memory leak in background location service"',
        },
      ];
      const result = scanCommits(commits, {});
      expect(ids(result.issueReferences)).toEqual([]);
      expect(ids(result.revertedIssueReferences)).toEqual(["DRIVE-320"]);
    });

    it("ignores version-like tokens (v1-2) without magic word", () => {
      const commits: CommitContext[] = [
        { sha: "a1", message: "Bump v1-2 to v1-3" },
        { sha: "r1", message: 'Revert "Bump v1-2 to v1-3"' },
      ];
      const result = scanCommits(commits, {});
      expect(ids(result.issueReferences)).toEqual([]);
      expect(ids(result.revertedIssueReferences)).toEqual([]);
    });
  });

  describe("git revert of a merge commit", () => {
    const merge = "Merge pull request #123 from org/user/eng-100-add-thing\n\nAdd thing";
    const revert =
      'Revert "Merge pull request #123 from org/user/eng-100-add-thing"\n\nThis reverts commit aaaa, reversing\nchanges made to bbbb.';
    const commit = (sha: string, message: string): CommitContext => ({
      sha,
      message,
      branchName: extractBranchNameFromMergeMessage(message),
    });

    it("reverts the merged branch's identifier", () => {
      const result = scanCommits([commit("r1", revert)], {});
      expect(ids(result.issueReferences)).toEqual([]);
      expect(ids(result.revertedIssueReferences)).toEqual(["ENG-100"]);
      expect(result.prNumbers).toEqual([]);
    });

    it("reverts when the revert is squash-merged", () => {
      const result = scanCommits(
        [commit("r1", 'Revert "Merge pull request #123 from org/user/eng-100-add-thing" (#456)')],
        {},
      );
      expect(ids(result.issueReferences)).toEqual([]);
      expect(ids(result.revertedIssueReferences)).toEqual(["ENG-100"]);
    });

    it("reverts when the merge and its revert ship together", () => {
      const result = scanCommits([commit("a1", merge), commit("r1", revert)], {});
      expect(ids(result.issueReferences)).toEqual([]);
      expect(ids(result.revertedIssueReferences)).toEqual(["ENG-100"]);
    });

    it("re-adds on a revert of the revert", () => {
      const reRevert = `Revert "${revert.split("\n")[0]}"\n\nThis reverts commit cccc.`;
      const result = scanCommits([commit("ra1", reRevert)], {});
      expect(ids(result.issueReferences)).toEqual(["ENG-100"]);
      expect(ids(result.revertedIssueReferences)).toEqual([]);
    });

    it("re-adds on a revert of a revert PR's merge", () => {
      const result = scanCommits(
        [commit("ra1", 'Revert "Merge pull request #456 from org/revert-123-user/eng-100-add-thing"')],
        {},
      );
      expect(ids(result.issueReferences)).toEqual(["ENG-100"]);
      expect(ids(result.revertedIssueReferences)).toEqual([]);
    });
  });

  describe.each(["[ENG-5] Add thing", "(ENG-5) Add thing", "ENG-5: Add thing"])("revert of %s", (subject) => {
    const add = { sha: "a1", message: subject };
    const revert = { sha: "r1", message: `Revert "${subject}"` };
    const reAdd = { sha: "rr1", message: `Revert "Revert "${subject}""` };

    it("reverts the issue", () => {
      const result = scanCommits([add, revert], {});
      expect(result.issueReferences).toEqual([]);
      expect(result.revertedIssueReferences).toEqual([{ identifier: "ENG-5", commitSha: "r1" }]);
    });

    it("re-adds the issue on a revert of the revert", () => {
      const result = scanCommits([add, revert, reAdd], {});
      expect(result.issueReferences).toEqual([{ identifier: "ENG-5", commitSha: "rr1" }]);
      expect(result.revertedIssueReferences).toEqual([]);
    });
  });

  describe("last-write-wins edge cases", () => {
    it("separates different issues into added and reverted lists", () => {
      const commits: CommitContext[] = [
        { sha: "a1", branchName: "user/eng-100", message: "Fixes ENG-100" },
        {
          sha: "r1",
          branchName: "revert-1-user/eng-200",
          message: 'Revert "ENG-200: something"',
        },
      ];
      const result = scanCommits(commits, {});
      expect(ids(result.issueReferences)).toEqual(["ENG-100"]);
      expect(ids(result.revertedIssueReferences)).toEqual(["ENG-200"]);
    });

    it("reverts when same issue is added then reverted", () => {
      const commits: CommitContext[] = [
        { sha: "a1", branchName: "user/eng-100" },
        {
          sha: "r1",
          branchName: "revert-1-user/eng-100",
          message: 'Revert "ENG-100: fix"',
        },
      ];
      const result = scanCommits(commits, {});
      expect(ids(result.issueReferences)).toEqual([]);
      expect(ids(result.revertedIssueReferences)).toEqual(["ENG-100"]);
    });

    it("adds when same issue is reverted then re-added", () => {
      const commits: CommitContext[] = [
        {
          sha: "r1",
          branchName: "revert-1-user/eng-100",
          message: 'Revert "ENG-100: fix"',
        },
        { sha: "a1", branchName: "user/eng-100" },
      ];
      const result = scanCommits(commits, {});
      expect(ids(result.issueReferences)).toEqual(["ENG-100"]);
      expect(ids(result.revertedIssueReferences)).toEqual([]);
    });

    it("body magic word adds the new issue when branch signals revert", () => {
      // GitHub's auto-revert form: branch is `revert-<N>-<original>` and the
      // revert author's body note `Fixes ENG-200` claims a new issue is closed
      // by reverting. The branch inner names the reverted work (ENG-100); the
      // body names the added work (ENG-200).
      const commits: CommitContext[] = [
        { sha: "a1", branchName: "user/eng-100" },
        {
          sha: "r1",
          branchName: "revert-1-user/eng-100",
          message: "Merge pull request #2\n\nFixes ENG-200",
        },
      ];
      const result = scanCommits(commits, {});
      expect(ids(result.issueReferences)).toEqual(["ENG-200"]);
      expect(ids(result.revertedIssueReferences)).toEqual(["ENG-100"]);
    });

    it("reverts via message-only revert even when previously added from branch", () => {
      const commits: CommitContext[] = [
        { sha: "a1", branchName: "user/eng-100", message: "Fixes ENG-100" },
        { sha: "r1", message: 'Revert "Fixes ENG-100"' },
      ];
      const result = scanCommits(commits, {});
      expect(ids(result.issueReferences)).toEqual([]);
      expect(ids(result.revertedIssueReferences)).toEqual(["ENG-100"]);
    });
  });

  describe("--include-subjects filter", () => {
    it("includes only commits whose subject matches the regex", () => {
      const commits: CommitContext[] = [
        { sha: "c1", message: "feat: add login. Fixes ENG-100" },
        { sha: "c2", message: "chore: bump deps. Fixes ENG-200" },
        { sha: "c3", message: "fix: handle null. Fixes ENG-300" },
      ];
      const result = scanCommits(commits, { includeSubjects: "^(feat|fix):" });
      expect(ids(result.issueReferences)).toEqual(["ENG-100", "ENG-300"]);
      expect(result.debugSink.inspectedShas).toEqual(["c1", "c3"]);
    });

    it("matches against the subject (first line) only, ignoring body", () => {
      const commits: CommitContext[] = [{ sha: "c1", message: "chore: tidy\n\nfeat: ENG-100 add login (in body)" }];
      const result = scanCommits(commits, { includeSubjects: "^feat:" });
      expect(ids(result.issueReferences)).toEqual([]);
      expect(result.debugSink.inspectedShas).toEqual([]);
    });

    it("supports unanchored substring patterns", () => {
      const commits: CommitContext[] = [
        { sha: "c1", message: "Squash: feat. Fixes ENG-100" },
        { sha: "c2", message: "chore: bump" },
      ];
      const result = scanCommits(commits, { includeSubjects: "feat" });
      expect(ids(result.issueReferences)).toEqual(["ENG-100"]);
    });

    it("skips commits with no message when a regex is set", () => {
      const commits: CommitContext[] = [
        { sha: "c1", branchName: "user/eng-100", message: null },
        { sha: "c2", branchName: "user/eng-200", message: "feat: add login" },
      ];
      const result = scanCommits(commits, { includeSubjects: "^feat:" });
      expect(ids(result.issueReferences)).toEqual(["ENG-200"]);
      expect(result.debugSink.inspectedShas).toEqual(["c2"]);
    });

    it("records the pattern on the debug sink", () => {
      const result = scanCommits([{ sha: "c1", message: "feat: x" }], { includeSubjects: "^feat:" });
      expect(result.debugSink.includeSubjects).toBe("^feat:");
    });

    it("leaves includeSubjects null when filter is disabled", () => {
      const result = scanCommits([{ sha: "c1", message: "anything" }], {});
      expect(result.debugSink.includeSubjects).toBeNull();
    });

    it("matches the inner subject of a revert so revert detection is not bypassed", () => {
      const commits: CommitContext[] = [
        { sha: "a1", message: "fix: login bug. Fixes ENG-100" },
        { sha: "r1", message: 'Revert "fix: login bug. Fixes ENG-100"' },
      ];
      const result = scanCommits(commits, { includeSubjects: "^(feat|fix):" });
      expect(ids(result.issueReferences)).toEqual([]);
      expect(ids(result.revertedIssueReferences)).toEqual(["ENG-100"]);
    });

    it("matches the inner subject through nested revert wrappers", () => {
      const commits: CommitContext[] = [
        {
          sha: "ra1",
          message: 'Revert "Revert "fix: login bug. Fixes ENG-100""',
        },
      ];
      const result = scanCommits(commits, { includeSubjects: "^(feat|fix):" });
      expect(ids(result.issueReferences)).toEqual(["ENG-100"]);
    });

    it("still skips commits whose inner subject does not match", () => {
      const commits: CommitContext[] = [{ sha: "r1", message: 'Revert "chore: bump deps. Fixes ENG-200"' }];
      const result = scanCommits(commits, { includeSubjects: "^(feat|fix):" });
      expect(ids(result.issueReferences)).toEqual([]);
      expect(ids(result.revertedIssueReferences)).toEqual([]);
    });
  });

  describe("--issue-pattern", () => {
    it("compiles the string pattern globally and case-insensitively", () => {
      const result = scanCommits(
        [
          { sha: "c1", message: "feat(api)[eng-123]: x" },
          { sha: "c2", message: "fix: DEV-123 DEV-124" },
        ],
        { issuePattern: "\\b([A-Z]+-\\d+)\\b" },
      );
      expect(ids(result.issueReferences)).toEqual(["DEV-123", "DEV-124", "ENG-123"]);
    });

    it("records the raw pattern on the debug sink", () => {
      expect(scanCommits([], { issuePattern: "\\[([A-Z]+-\\d+)\\]" }).debugSink.issuePattern).toBe(
        "\\[([A-Z]+-\\d+)\\]",
      );
      expect(scanCommits([], {}).debugSink.issuePattern).toBeNull();
    });

    it("does not scan issue patterns on commits excluded by --include-subjects", () => {
      const result = scanCommits([{ sha: "c1", message: "chore[ENG-123]: bump" }], {
        includeSubjects: "^feat:",
        issuePattern: "\\[([A-Z]+-\\d+)\\]",
      });
      expect(result.issueReferences).toEqual([]);
      expect(result.debugSink.inspectedShas).toEqual([]);
    });

    it("warns when the pattern matches but group 1 has no valid identifier", () => {
      const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
      scanCommits([{ sha: "c1", message: "chore[notanid]: bump" }], { issuePattern: "\\[(\\w+)\\]" });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("group 1"));
      warn.mockRestore();
    });

    it("does not warn when the flag is unset", () => {
      const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
      scanCommits([{ sha: "c1", message: "chore[notanid]: bump" }]);
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    });
  });

  describe("unreferenced commits", () => {
    it("reports commits with no issue, branch or PR/MR reference", () => {
      const commits: CommitContext[] = [
        // GitLab fast-forward merge: no merge commit, no `See merge request` trailer
        { sha: "ff1", message: "Add charlie file" },
        { sha: "mr1", message: "Merge branch 'feature' into 'main'\n\nSee merge request group/project!42" },
        { sha: "key1", message: "Fixes ENG-123" },
        { sha: "br1", branchName: "user/eng-456-thing", message: "Thing" },
        { sha: "rv1", message: 'Revert "Fixes ENG-789"' },
      ];

      const result = scanCommits(commits, {});
      expect(result.unreferencedCommits.map((c) => c.sha)).toEqual(["ff1"]);
    });

    it("ignores commits excluded by --include-subjects", () => {
      const commits: CommitContext[] = [
        { sha: "a", message: "chore: bump deps" },
        { sha: "b", message: "feat: add charlie file" },
      ];

      const result = scanCommits(commits, { includeSubjects: "^feat" });
      expect(result.unreferencedCommits.map((c) => c.sha)).toEqual(["b"]);
    });

    const noReferenceLogs = (verbose: { mock: { calls: unknown[][] } }) =>
      verbose.mock.calls.map(([message]) => String(message)).filter((m) => m.startsWith("No reference found"));

    it("logs unreferenced commits at verbose level even when other commits have references", () => {
      const verbose = vi.spyOn(log, "verbose").mockImplementation(() => {});
      const commits: CommitContext[] = [
        { sha: "1111111aaaa", message: "Fixes ENG-123" },
        { sha: "2222222bbbb", message: "Add charlie file" },
        { sha: "3333333cccc", message: "Merge branch 'feature' into 'main'\n\nSee merge request group/project!42" },
        { sha: "4444444dddd", message: "Update docs\n\nLonger body" },
      ];

      scanCommits(commits, {});

      expect(noReferenceLogs(verbose)).toEqual([
        "No reference found in commit 2222222: Add charlie file",
        "No reference found in commit 4444444: Update docs",
      ]);
      verbose.mockRestore();
    });

    it("keeps the full subject, including Revert prefixes, in the verbose log", () => {
      const verbose = vi.spyOn(log, "verbose").mockImplementation(() => {});
      const commits: CommitContext[] = [{ sha: "5555555eeee", message: 'Revert "Add charlie file"' }];

      scanCommits(commits, {});

      expect(noReferenceLogs(verbose)).toEqual(['No reference found in commit 5555555: Revert "Add charlie file"']);
      verbose.mockRestore();
    });
  });
});
