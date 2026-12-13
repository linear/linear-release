import { execFileSync, spawn } from "node:child_process";
import { ConfigurationError } from "./provider";
import type { CommitContext, GitInfo } from "./types";
import { error as logError, verbose, warn } from "./log";

// Full IDs are 40 hex (SHA-1) or 64 hex (SHA-256 repositories); abbreviations can be any length in between.
const SHA_PATTERN = /^[0-9a-f]{7,64}$/i;
const FULL_SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

/** Preserves a leading "!" while cleaning the path for use as a git pathspec. */
export function normalizePathspec(pattern: string): string {
  const trimmed = pattern.trim();
  const exclude = trimmed.startsWith("!");
  const path = (exclude ? trimmed.slice(1) : trimmed).trim().replace(/^(\.\/|\/)+/, "");
  return exclude ? `!${path}` : path;
}

/**
 * Builds git pathspec arguments from include and exclude patterns.
 *
 * Uses `:(top,glob)` pathspec prefix for includes and
 * `:(top,glob,exclude)` for patterns prefixed with `!`:
 * - `top`: paths are relative to repo root, not the current working directory
 * - `glob`: enables `**` for recursive matching (e.g., "src/**")
 * - `exclude`: removes matching paths after positive pathspecs are resolved
 *
 * Git treats an exclusion-only pathspec as matching everything first, which
 * lets configurations use `!mobile/**` without also specifying `**`.
 *
 * A negation with no path (`!`) is rejected rather than dropped: silently
 * ignoring it would run the scan unfiltered and sweep unrelated commits into
 * the release.
 *
 * @see https://git-scm.com/docs/gitglossary#Documentation/gitglossary.txt-aiddefpathspec
 */
export function buildPathspecArgs(includePaths: string[] | null): string[] {
  if (!includePaths || includePaths.length === 0) {
    return [];
  }
  const patterns = includePaths.map((p) => normalizePathspec(p)).filter((p) => p.length > 0);
  if (patterns.includes("!")) {
    throw new ConfigurationError(
      'Invalid path filter "!": a negation must include a path (e.g. "!mobile/**")',
      "invalid-path-filter",
    );
  }
  const pathspecs = patterns.map((p) => (p.startsWith("!") ? `:(top,glob,exclude)${p.slice(1)}` : `:(top,glob)${p}`));
  if (pathspecs.length === 0) {
    return [];
  }
  return ["--", ...pathspecs];
}

/**
 * Verifies the runtime environment can satisfy the CLI's git requirements:
 *   1. The `git` binary is on PATH.
 *   2. The current working directory is inside a git repository.
 *
 * Call once at startup, before any other git operations, so cryptic
 * downstream failures (ENOENT, "not a git repository") become useful
 * diagnostics for CI users.
 */
export function assertGitAvailable(cwd: string = process.cwd()): void {
  try {
    execFileSync("git", ["--version"], {
      cwd,
      stdio: ["ignore", "ignore", "pipe"],
    });
  } catch {
    throw new Error(
      "linear-release requires `git` on PATH, but `git --version` failed. Please make sure that git is installed and available.",
    );
  }

  try {
    execFileSync("git", ["rev-parse", "--is-inside-work-tree"], {
      cwd,
      stdio: ["ignore", "ignore", "pipe"],
    });
  } catch {
    throw new Error("linear-release must run inside a git repository, but no `.git` directory was found.");
  }
}

export function getCurrentGitInfo(cwd: string = process.cwd()): GitInfo {
  let branch: string | null = null;
  let commit: string | null = null;
  let message: string | null = null;

  try {
    branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
    })
      .trim()
      .replace(/^HEAD$/, "detached");
  } catch {}

  try {
    commit = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
    }).trim();
  } catch {}

  try {
    message = execFileSync("git", ["log", "-1", "--pretty=%B"], {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
    })
      .trim()
      .replace(/\s+/g, " ");
  } catch {}

  return { branch, commit, message };
}

/**
 * Extracts the most relevant branch name from git decoration refs.
 * Prefers feature branches over common branches (main, master, develop, etc.)
 * and picks the longest name when multiple candidates exist.
 */
export function extractBranchName(rawDecorations: string | undefined): string | null {
  if (!rawDecorations || rawDecorations.trim().length === 0) {
    return null;
  }

  const refs = rawDecorations.split(",").map((ref) => ref.trim());

  const branches = refs
    .map((ref) => ref.replace(/^HEAD ->\s*/, ""))
    .filter((ref) => ref.length > 0 && !ref.toLowerCase().startsWith("tag:") && !ref.startsWith("origin/HEAD"));

  if (branches.length === 0) {
    return null;
  }

  const common = new Set(["main", "master", "develop", "dev", "staging", "production", "prod"]);

  const normalizedBranches = branches.map((b) => b.replace(/^remotes\/[^/]+\//, ""));

  const candidates = normalizedBranches.filter((b) => !common.has(b.toLowerCase()));

  const preferred = candidates.length > 0 ? candidates : normalizedBranches;

  return preferred.sort((a, b) => b.length - a.length)[0]!;
}

/**
 * Implicit scan boundary for a first-time release sync (no prior release SHA).
 * Expands a merge HEAD to its first parent so the merged-in branch's commits
 * are in range — issue keys live there, not on the merge node itself.
 */
export function resolveFirstSyncBoundary(currentSha: string, cwd: string = process.cwd()): string {
  const parents = getCommitParents(currentSha, cwd);
  if (parents.length > 1 && parents[0]) {
    return parents[0];
  }
  return currentSha;
}

/**
 * Returns `sha`'s parent SHAs in order. Empty array if the commit has no
 * reachable parents — root commit, unknown SHA, or shallow clone where the
 * parents aren't in the local repo. Merges have 2+ entries.
 */
export function getCommitParents(sha: string, cwd: string = process.cwd()): string[] {
  if (!SHA_PATTERN.test(sha)) {
    return [];
  }
  try {
    const out = execFileSync("git", ["log", "-1", "--format=%P", sha], {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
    }).trim();
    return out ? out.split(" ").filter((p) => FULL_SHA_PATTERN.test(p)) : [];
  } catch {
    return [];
  }
}

/**
 * Counts commits in `fromSha..toSha` (exclusive of `fromSha`). Returns null
 * when the count cannot be determined; callers treat that as "no guard".
 */
export function countCommitsInRange(fromSha: string, toSha: string, cwd: string = process.cwd()): number | null {
  try {
    const out = execFileSync("git", ["rev-list", "--count", `${fromSha}..${toSha}`], {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
    }).trim();
    const count = Number.parseInt(out, 10);
    return Number.isNaN(count) ? null : count;
  } catch {
    return null;
  }
}

export function commitExists(sha: string, cwd: string = process.cwd()): boolean {
  if (!SHA_PATTERN.test(sha)) {
    return false;
  }
  try {
    execFileSync("git", ["cat-file", "-e", `${sha}^{commit}`], {
      cwd,
      stdio: ["ignore", "ignore", "ignore"],
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * True iff `sha` is reachable by walking parents from `headSha`.
 *
 * Used to verify that a candidate base SHA is actually on HEAD's history before
 * we hand it to `git log <base>..<HEAD>` — a candidate from a side branch (e.g.
 * a hotfix release) will scan a wrong range otherwise.
 *
 * Caveat on shallow clones: `git merge-base --is-ancestor` exits 1 both when
 * `sha` is genuinely not an ancestor AND when the walk hits a shallow boundary
 * before reaching `sha`. Callers that need to disambiguate should use
 * `verifyAncestorReachable`, which deepens and retries on shallow cutoffs.
 */
export function isAncestor(sha: string, headSha: string, cwd: string = process.cwd()): boolean {
  if (!SHA_PATTERN.test(sha) || !SHA_PATTERN.test(headSha)) {
    return false;
  }
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", sha, headSha], {
      cwd,
      stdio: ["ignore", "ignore", "ignore"],
    });
    return true;
  } catch {
    return false;
  }
}

/** Returns true if the repository at `cwd` is a shallow clone, false otherwise. */
export function isShallowRepository(cwd: string = process.cwd()): boolean {
  try {
    const out = execFileSync("git", ["rev-parse", "--is-shallow-repository"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out.trim() === "true";
  } catch {
    return false;
  }
}

const DEEPEN_STRATEGIES = [
  { args: ["fetch", "--deepen=200", "origin"], label: "Deepening by 200 commits" },
  { args: ["fetch", "--deepen=500", "origin"], label: "Deepening by 500 commits" },
  { args: ["fetch", "--unshallow", "origin"], label: "Fetching full history" },
];

const FETCH_TIMEOUT_MS = 30_000;

let fetchDeadlineMs: number | null = null;

/** Caps every git fetch at the given epoch-ms deadline; null restores the per-fetch default. */
export function setFetchDeadline(deadlineMs: number | null): void {
  fetchDeadlineMs = deadlineMs;
}

export class GitFetchTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitFetchTimeoutError";
  }
}

function runFetch(args: string[], cwd: string): void {
  const command = `git ${args.join(" ")}`;
  const limitMs =
    fetchDeadlineMs === null ? FETCH_TIMEOUT_MS : Math.floor(Math.min(FETCH_TIMEOUT_MS, fetchDeadlineMs - Date.now()));
  if (limitMs <= 0) {
    throw new GitFetchTimeoutError(
      `${command} not started: no time left in the --timeout budget. Raise --timeout or fetch more history in CI (for example a full clone).`,
    );
  }
  const limit = limitMs >= 1000 ? `${Math.round(limitMs / 1000)}s` : `${limitMs}ms`;
  verbose(`Running ${command} (time limit ${limit})`);
  const started = Date.now();
  try {
    // A timeout of 0 means "no limit" to execFileSync, hence the limitMs <= 0 guard above.
    execFileSync("git", args, { cwd, stdio: ["ignore", "ignore", "pipe"], encoding: "utf8", timeout: limitMs });
  } catch (e) {
    const err = e as NodeJS.ErrnoException & { stderr?: string | Buffer | null };
    if (err.code === "ETIMEDOUT" || Date.now() - started >= limitMs) {
      const remedy =
        limitMs < FETCH_TIMEOUT_MS
          ? "Raise --timeout or fetch more history in CI (for example a full clone)."
          : "Fetch more history in CI (for example a full clone), or fetch the base branch before running linear-release.";
      throw new GitFetchTimeoutError(`${command} timed out after ${limit}. ${remedy}`);
    }
    const stderr = (err.stderr ?? "").toString().trim();
    throw new Error(`${command} failed: ${stderr || err.message}`);
  }
}

function deepenUntil(cwd: string, check: () => boolean): boolean {
  for (const { args, label } of DEEPEN_STRATEGIES) {
    verbose(label);
    try {
      runFetch(args, cwd);
    } catch (e) {
      if (e instanceof GitFetchTimeoutError) {
        throw e;
      }
      const reason = e instanceof Error ? e.message : String(e);
      verbose(`Strategy "${label}" failed: ${reason}`);
      continue;
    }
    if (check()) {
      return true;
    }
  }
  return false;
}

/**
 * Returns true if `sha` is an ancestor of `headSha`, deepening a shallow clone
 * as needed to obtain a definitive answer.
 *
 * `isAncestor` alone isn't enough on shallow repos: `merge-base --is-ancestor`
 * exits 1 both for genuine non-ancestors and for walks that hit a shallow graft
 * before reaching `sha` — the two cases share an exit code. And `commitExists`
 * can return true for an object that was pulled in as a side-branch boundary
 * parent even when that commit isn't yet walkable from `headSha`. Disambiguate
 * by deepening and retrying.
 */
export function verifyAncestorReachable(sha: string, headSha: string, cwd: string = process.cwd()): boolean {
  if (!SHA_PATTERN.test(sha) || !SHA_PATTERN.test(headSha)) {
    return false;
  }
  if (sha === headSha) {
    return true;
  }

  const isReachable = () => commitExists(sha, cwd) && isAncestor(sha, headSha, cwd);

  if (isReachable()) {
    return true;
  }
  if (!isShallowRepository(cwd)) {
    // Deep repo: this negative is real, not a shallow cutoff.
    return false;
  }

  verbose(`Cannot confirm ${sha.slice(0, 7)} is an ancestor of ${headSha.slice(0, 7)} on shallow repo; deepening`);

  if (deepenUntil(cwd, isReachable)) {
    verbose(`Confirmed ${sha.slice(0, 7)} is an ancestor of ${headSha.slice(0, 7)}`);
    return true;
  }
  return false;
}

/**
 * True iff HEAD is an ancestor of the anchor (HEAD is behind it). Deepens a shallow clone
 * only until either direction is confirmed: once the anchor is known to be an ancestor of HEAD,
 * HEAD cannot be behind it, so further fetches would be wasted.
 */
export function isBehindAnchor(headSha: string, anchorSha: string, cwd: string = process.cwd()): boolean {
  if (!SHA_PATTERN.test(headSha) || !SHA_PATTERN.test(anchorSha)) {
    return false;
  }
  if (headSha === anchorSha) {
    return true;
  }

  const headBehind = () => commitExists(headSha, cwd) && isAncestor(headSha, anchorSha, cwd);
  const anchorBehind = () => commitExists(anchorSha, cwd) && isAncestor(anchorSha, headSha, cwd);

  if (headBehind()) {
    return true;
  }
  if (anchorBehind() || !isShallowRepository(cwd)) {
    return false;
  }

  verbose(`Cannot order ${headSha.slice(0, 7)} and ${anchorSha.slice(0, 7)} on shallow repo; deepening`);
  deepenUntil(cwd, () => headBehind() || anchorBehind());
  return headBehind();
}

/**
 * Resolves a git ref, tag, or SHA to a full commit SHA.
 *
 * Shallow or single-branch clones often lack the target locally:
 *   - SHA-like inputs: deepen history until the commit is reachable.
 *   - Tag or branch refs: `git fetch origin <ref>` populates FETCH_HEAD with
 *     the resolved commit for both kinds, without needing to know which.
 */
export function resolveCommitRef(ref: string, cwd: string = process.cwd()): string {
  const resolve = (target: string = ref) =>
    execFileSync("git", ["rev-parse", "--verify", "--end-of-options", `${target}^{commit}`], {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
    }).trim();

  try {
    return resolve();
  } catch {
    if (SHA_PATTERN.test(ref)) {
      ensureCommitAvailable(ref, cwd);
      return resolve();
    }
    try {
      verbose(`Ref "${ref}" not in local history; fetching from origin`);
      runFetch(["fetch", "--", "origin", ref], cwd);
      return resolve("FETCH_HEAD");
    } catch (e) {
      if (e instanceof GitFetchTimeoutError) {
        throw e;
      }
      throw new Error(`Could not resolve "${ref}" to a commit. Use a valid commit SHA, tag, or ref.`);
    }
  }
}

/**
 * Extracts the branch name from a merge commit message.
 * Supports:
 *   - GitHub: "Merge pull request #X from owner/branch-name"
 *   - GitLab: "Merge branch 'branch-name' into 'target'"
 *   - GitLab (no target): "Merge branch 'branch-name'"
 *   - Bitbucket: "Merged in branch-name (pull request #X)"
 */
export function extractBranchNameFromMergeMessage(message: string | null | undefined): string | null {
  if (!message) {
    return null;
  }
  // GitHub: "Merge pull request #123 from owner/branch-name"
  const githubMatch = message.match(/^Merge pull request #\d+ from [^/\s]+\/(\S+)/i);
  if (githubMatch?.[1]) {
    return githubMatch[1];
  }
  // GitLab: "Merge branch 'branch-name' into 'target'" or "Merge branch 'branch-name'"
  const gitlabMatch = message.match(/^Merge branch '([^']+)'/i);
  if (gitlabMatch?.[1]) {
    return gitlabMatch[1];
  }
  // Bitbucket: "Merged in feature/ENG-123-fix-auth (pull request #42)"
  const bitbucketMatch = message.match(/^Merged in (\S+) \(pull request #\d+\)/i);
  return bitbucketMatch?.[1] ?? null;
}

/**
 * Parses a commit chunk (from git log --format=%H%x1f%B%x1f%D) into a CommitContext.
 * Prefers branch name from merge message over decorations for issue tracking.
 *
 * A ref decoration is only read on a regular commit. A merge commit is an
 * integration node whose real content arrives via its parents; a ref pointing at
 * one is the mainline or a branch merely cut from it and never committed onto
 * (whose key is not this commit's work), so a merge takes its branch name solely
 * from a parseable merge message. A regular commit may fall back to decorations —
 * the GitLab fast-forward / direct-push case where the key lives only in the ref.
 * Disabling detectBranchRefs skips that fallback, including unrelated empty
 * branches pointing at shipped commits, while preserving merge-message branches.
 */
function parseCommitChunk(chunk: string, detectBranchRefs: boolean): CommitContext {
  const [sha, rawMessage, rawDecorations, rawParents] = chunk.split("\x1f");
  // Collapse runs of horizontal whitespace, but keep newlines so downstream
  // extractors can tell the title from the body and skip nested commit blocks.
  const message = (rawMessage ?? "").trim().replace(/[ \t]+/g, " ");
  // %P is the parent SHAs, space-separated and empty for a root commit. Keep only
  // full hashes so a root commit yields [] rather than [""], letting
  // parents.length reliably tell a merge (2+) from a normal commit (1).
  const parents = (rawParents ?? "")
    .trim()
    .split(/\s+/)
    .filter((p) => FULL_SHA_PATTERN.test(p));
  const isMerge = parents.length >= 2;
  const branchName =
    extractBranchNameFromMergeMessage(message) ??
    (isMerge || !detectBranchRefs ? null : extractBranchName(rawDecorations));

  return { sha: sha.trim(), branchName, message, parents };
}

/**
 * Returns the commit context for a single commit without path filtering.
 */
export async function getCommitContext(sha: string, cwd: string = process.cwd()): Promise<CommitContext | null> {
  if (!SHA_PATTERN.test(sha)) {
    warn(`Invalid commit SHA format "${sha}"`);
    return null;
  }
  try {
    return (await runLog(["-1", sha], cwd))[0] ?? null;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    warn(`Failed to read commit ${sha.slice(0, 7)}: ${message}`);
    return null;
  }
}

/**
 * Ensures a commit is available in the local repository.
 * For shallow clones, progressively fetches more history until the commit is found.
 * Throws if the commit cannot be made available (e.g., not on the current branch).
 */
export function ensureCommitAvailable(sha: string, cwd: string = process.cwd()): void {
  if (!SHA_PATTERN.test(sha)) {
    throw new Error(`Invalid commit SHA format "${sha}"`);
  }
  if (commitExists(sha, cwd)) {
    return;
  }

  verbose(`Commit ${sha} not in local history (likely shallow clone)`);

  if (deepenUntil(cwd, () => commitExists(sha, cwd))) {
    verbose(`Found commit ${sha}`);
    return;
  }

  const currentBranch = getCurrentGitInfo(cwd).branch ?? "unknown";
  throw new Error(
    `Commit ${sha} not reachable from branch "${currentBranch}" even after fetching full history. ` +
      `Ensure the commit exists on branch "${currentBranch}".`,
  );
}

function runLog(rangeArgs: string[], cwd: string, detectBranchRefs = true): Promise<CommitContext[]> {
  const args = ["log", "--format=%H%x1f%B%x1f%D%x1f%P%x1e", ...rangeArgs];

  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    const commits: CommitContext[] = [];
    let stdoutBuffer = Buffer.alloc(0);
    let stderrTail = Buffer.alloc(0);
    let settled = false;

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBuffer = Buffer.concat([stdoutBuffer, chunk]);
      let separatorIndex = stdoutBuffer.indexOf(0x1e);
      while (separatorIndex !== -1) {
        const record = stdoutBuffer.subarray(0, separatorIndex).toString("utf8");
        stdoutBuffer = stdoutBuffer.subarray(separatorIndex + 1);
        if (record.trim().length > 0) {
          commits.push(parseCommitChunk(record, detectBranchRefs));
        }
        separatorIndex = stdoutBuffer.indexOf(0x1e);
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderrTail = Buffer.concat([stderrTail, chunk]).subarray(-4096);
    });

    const fail = (exitCode: number | null, cause?: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      const stderr = stderrTail.toString("utf8").trim();
      const details = [
        `git args: ${JSON.stringify(args)}`,
        `exit code: ${exitCode ?? "null"}`,
        cause?.message,
        `stderr: ${stderr}`,
      ].filter(Boolean);
      reject(new Error(details.join("; ")));
    };

    child.once("error", (error) => fail(child.exitCode, error));
    child.once("close", (code) => {
      if (code !== 0) {
        fail(code);
        return;
      }
      if (settled) {
        return;
      }
      const trailingRecord = stdoutBuffer.toString("utf8");
      if (trailingRecord.trim().length > 0) {
        commits.push(parseCommitChunk(trailingRecord, detectBranchRefs));
      }
      settled = true;
      resolve(commits);
    });
  });
}

/**
 * Whether merge `commit` delivered net changes to the filtered paths, compared to
 * its first parent (the branch it was merged into). Non-merges pass through.
 *
 * Without this, `--full-history` retains a stale branch's merge for paths it never
 * touched — they differ across the merge only because the target branch advanced
 * while the branch was open — leaking the issue key on the merge subject. The
 * first-parent diff is empty for those and non-empty when the merge really
 * delivered the paths, so a merge whose issue key lives only on its subject is
 * still kept when it actually touched the paths. On an unexpected diff failure,
 * keep the merge rather than drop real work.
 */
function mergeDeliversToPaths(commit: CommitContext, pathspecArgs: string[], cwd: string): boolean {
  const parents = commit.parents ?? [];
  if (parents.length <= 1) {
    return true;
  }
  try {
    // Plumbing compares object IDs only; porcelain `git diff` reads file contents, which a blobless clone fetches.
    execFileSync("git", ["diff-tree", "-r", "--quiet", parents[0]!, commit.sha, ...pathspecArgs], {
      cwd,
      stdio: ["ignore", "ignore", "pipe"],
    });
    return false;
  } catch (e) {
    const status = (e as { status?: number }).status;
    if (status === 1) {
      return true;
    }
    warn(
      `Could not diff merge ${commit.sha.slice(0, 7)} against its first parent; keeping it under the path filter. ${
        e instanceof Error ? e.message : String(e)
      }`,
    );
    return true;
  }
}

/**
 * Returns commits between two SHAs, optionally filtered by file paths.
 *
 * `--full-history` (only when `includePaths` is set): a non-evil merge's
 * tree equals one of its parents' trees, so under a pathspec it's TREESAME
 * and git's default simplification drops it. That's true of every provider's
 * merge commit (GitHub, GitLab MR, Bitbucket PR, plain `git merge --no-ff`)
 * and would lose the issue keys encoded in their feature-branch names. Merges
 * it keeps are then passed through `mergeDeliversToPaths`, which drops a
 * stale-branch merge that delivered no net change to the filtered paths so its
 * subject key isn't attributed to a surface it never touched.
 *
 * `--no-walk` (only when `fromSha === toSha`): without it, `git log -1 <sha>
 * -- <paths>` walks back from `<sha>` to the first ancestor matching the
 * pathspec — silently returning an unrelated commit when `<sha>` itself
 * doesn't match. Callers that need true `sha..sha` empty-range semantics can
 * pass `inspectSingleCommit: false`.
 *
 * @param fromSha - Starting commit SHA (exclusive)
 * @param toSha - Ending commit SHA (inclusive)
 * @param options.includePaths - Glob patterns to filter commits by file paths (relative to repo root)
 * @param options.inspectSingleCommit - When SHAs match, inspect that one commit instead of treating it as an empty range
 * @param options.detectBranchRefs - Infer source branches from ref decorations (defaults to true)
 * @param options.cwd - Working directory for git commands (defaults to process.cwd())
 */
export async function getCommitContextsBetweenShas(
  fromSha: string,
  toSha: string,
  options: {
    includePaths?: string[] | null;
    inspectSingleCommit?: boolean;
    detectBranchRefs?: boolean;
    cwd?: string;
  } = {},
): Promise<CommitContext[]> {
  const { includePaths = null, inspectSingleCommit = true, detectBranchRefs = true, cwd = process.cwd() } = options;

  if (!SHA_PATTERN.test(fromSha)) {
    warn(`Invalid "from" SHA format "${fromSha}"`);
    return [];
  }
  if (!SHA_PATTERN.test(toSha)) {
    warn(`Invalid "to" SHA format "${toSha}"`);
    return [];
  }

  const inspectingSingleCommit = fromSha === toSha && inspectSingleCommit;
  const pathspecArgs = buildPathspecArgs(includePaths);
  const rangeArgs = [
    ...(includePaths?.length ? ["--full-history"] : []),
    ...(inspectingSingleCommit ? ["--no-walk", toSha] : [`${fromSha}..${toSha}`]),
    ...pathspecArgs,
  ];
  const logged = await runLog(rangeArgs, cwd, detectBranchRefs);
  const commits = pathspecArgs.length
    ? logged.filter((commit) => mergeDeliversToPaths(commit, pathspecArgs, cwd))
    : logged;

  if (commits.length === 0) {
    if (inspectingSingleCommit) {
      const pathFilter = includePaths?.length ? ` include paths: ${includePaths.join(", ")}` : "";
      verbose(`Commit ${toSha.slice(0, 7)} did not match${pathFilter}`);
    } else {
      const pathFilter = includePaths?.length ? ` matching include paths: ${includePaths.join(", ")}` : "";
      verbose(`No commits found between ${fromSha.slice(0, 7)}..${toSha.slice(0, 7)}${pathFilter}`);
    }
  }

  return commits;
}

export function getRemoteUrl(remote: string = "origin", cwd: string = process.cwd()): string | null {
  try {
    return execFileSync("git", ["remote", "get-url", "--", remote], {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
    }).trim();
  } catch (error) {
    logError(`Failed to read repo info: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

export function getPullRequestNumbers(commits: CommitContext[]): number[] {
  const prNumbers = new Set<number>();

  for (const commit of commits) {
    if (!commit.message) {
      continue;
    }

    const matches = commit.message.matchAll(/\(#(\d+)\)/g);
    for (const match of matches) {
      const prNumber = Number.parseInt(match[1]!, 10);
      if (!Number.isNaN(prNumber)) {
        verbose(`Found pull request number ${prNumber} in commit ${commit.sha}`);
        prNumbers.add(prNumber);
      }
    }
  }

  return Array.from(prNumbers);
}
