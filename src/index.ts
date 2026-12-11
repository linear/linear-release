import { readFileSync } from "node:fs";
import { LinearClient, LinearClientOptions } from "@linear/sdk";
import {
  assertGitAvailable,
  countCommitsInRange,
  ensureCommitAvailable,
  getCommitContextsBetweenShas,
  getCurrentGitInfo,
  getRemoteUrl,
  isAncestor,
  GitFetchTimeoutError,
  isBehindAnchor,
  resolveCommitRef,
  setFetchDeadline,
  verifyAncestorReachable,
} from "./git";
import {
  assertBaseRefIsAncestor,
  evaluateScanRangeSize,
  findAnchorAheadOfHead,
  getBroadScanWarning,
  ScanBase,
  selectAutomaticScanBase,
  shouldCreateReleaseForScan,
} from "./scan-base";
import { scanCommits } from "./scan";
import {
  Release,
  AccessKeyPipelineSettingsResponse,
  AccessKeyRecentReleasesResponse,
  AccessKeySyncReleaseResponse,
  AccessKeyCompleteReleaseResponse,
  AccessKeyUpdateByPipelineResponse,
  CommitContext,
  DebugSink,
  IssueReference,
  ResolvedRepoInfo,
} from "./types";
import {
  getCLIWarnings,
  parseCLIArgs,
  ReleaseContentSource,
  ReleaseDocumentSpec,
  ReleaseLink,
  ReleaseNoteSpec,
} from "./args";
import { error, info, setJsonMode, setLogLevel, setStderr, verbose, warn } from "./log";
import { pluralize } from "./util";
import { buildUserAgent } from "./user-agent";
import { commitsNeedingPullRequestLookup, findMergedPullRequests } from "./github";
import { withRetry } from "./retry";
import { getCliVersion } from "./version";
import { ConfigurationError, parseRepoUrl, resolveRepoInfo } from "./provider";

if (process.argv.includes("--version") || process.argv.includes("-v")) {
  console.log(getCliVersion());
  process.exit(0);
}

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(`Linear Release CLI v${getCliVersion()}

Integrate CI/CD pipelines with Linear releases.

Usage: linear-release <command> [options]

Commands:
  sync      Create or update a release by scanning commits (default)
  complete  Mark the current release as complete
  update    Update the deployment stage of a release

Options:
  --name=<name>              Custom release name
  --release-version=<version>  Release version identifier
  --description=<description>  Release description (empty string clears it)
  --stage=<stage>            Deployment stage (required for update)
  --include-paths=<paths>    Filter commits by file paths (comma-separated globs)
  --include-subjects=<regex> Filter commits whose subject (first line) matches the regex
  --no-branch-ref-detection  Disable issue detection from Git branch pointers; preserve issue keys and source branches recorded in commit messages
  --issue-pattern=<regex>    Extract issue IDs captured by group 1 from commit subjects (e.g. "\\[([A-Z]+-\\d+)\\]")
  --github-pr-lookup         Ask GitHub which merged pull requests contain the scanned commits (needs GITHUB_TOKEN); finds pull requests merged by fast-forward or rebase
  --link <URL|Label=URL>       Add a link to the targeted release (repeatable)
  --document <Title=content> Attach a document to the release (repeatable, Title required)
  --document-file <[Title=]path> Attach a document from a file (title inferred from basename if omitted; "-" for stdin requires Title=-; repeatable)
  --release-notes <content>  Set the release notes covering this release (last-wins)
  --release-notes-file <path> Set release notes from a file ("-" for stdin; last-wins)
  --base-ref=<ref>           Override sync scan base (exclusive; scans <ref>..HEAD)
  --timeout=<seconds>        Abort if the operation exceeds this duration (default: 60)
  --json                     Output result as JSON (logs emitted as JSON Lines on stderr)
  --dry-run                  Scan and call read-only Linear APIs, but skip create/update mutations
  --quiet                    Suppress info-level output (warnings and errors still printed)
  --verbose                  Print detailed progress including debug diagnostics
  -v, --version              Show version number
  -h, --help                 Show this help message

Environment:
  LINEAR_ACCESS_KEY          Pipeline access key (required)
  LINEAR_VCS_PROVIDER        Override VCS provider detection: github|gitlab|bitbucket

Examples:
  linear-release sync
  linear-release sync --name="Release 1.2.0" --release-version="1.2.0"
  linear-release sync --release-version="1.2.0" --description="Android + iOS"
  linear-release complete
  linear-release update --stage=production
  linear-release sync --include-paths="apps/web/**,packages/**"
  linear-release sync --include-subjects="[A-Z]{2,}-[0-9]+"
  linear-release sync --link "https://ci.example.com/run/123"
  linear-release sync --link "Pipeline=https://ci.example.com/run/123"
  linear-release sync --document-file "Changelog=./CHANGELOG.md"
  linear-release sync --document-file ./CHANGELOG.md
  linear-release sync --release-notes-file ./release-notes.md
  linear-release sync --base-ref=<last-released-ref> --include-paths="apps/web/**"
`);
  process.exit(0);
}

const accessKey: string = process.env.LINEAR_ACCESS_KEY || "";

if (!accessKey) {
  error("LINEAR_ACCESS_KEY environment variable must be set");
  process.exit(1);
}

let parsedArgs: ReturnType<typeof parseCLIArgs>;
try {
  parsedArgs = parseCLIArgs(process.argv.slice(2));
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  error(`${message} (run linear-release --help for usage)`);
  process.exit(1);
}
const {
  command,
  releaseName,
  releaseVersion,
  releaseDescription,
  stageName,
  baseRef,
  includePaths,
  includeSubjects,
  issuePattern,
  detectBranchRefs,
  githubPrLookup,
  links,
  documents: documentSpecs,
  releaseNotes: releaseNotesSpec,
  jsonOutput,
  dryRun,
  timeoutSeconds,
  logLevel,
} = parsedArgs;
const cliWarnings = getCLIWarnings(parsedArgs);

type ReleaseDocument = { title: string; content: string };
type ReleaseNotes = { content: string; title?: string };

let stdinContent: string | undefined;
function readStdinOnce(flag: string): string {
  if (stdinContent === undefined) {
    stdinContent = readFileSync(0, "utf8");
  } else {
    throw new Error(
      `${flag} cannot consume stdin: another flag already read from stdin. Use "-" with at most one --document-file or --release-notes-file.`,
    );
  }
  return stdinContent;
}

function resolveContent(source: ReleaseContentSource, flag: string): string {
  if (source.kind === "inline") {
    return source.content;
  }
  if (source.path === "-") {
    return readStdinOnce(flag);
  }
  try {
    return readFileSync(source.path, "utf8");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to read ${flag} file "${source.path}": ${message}`);
  }
}

function resolveDocuments(specs: ReleaseDocumentSpec[]): ReleaseDocument[] {
  const flag = "--document-file";
  return specs.map((spec) => ({ title: spec.title, content: resolveContent(spec.source, flag) }));
}

function resolveReleaseNotes(spec: ReleaseNoteSpec | undefined): ReleaseNotes | undefined {
  if (!spec) return undefined;
  return { content: resolveContent(spec.source, "--release-notes-file") };
}

let documents: ReleaseDocument[];
let releaseNotes: ReleaseNotes | undefined;
try {
  documents = resolveDocuments(documentSpecs);
  releaseNotes = resolveReleaseNotes(releaseNotesSpec);
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  error(`${message} (run linear-release --help for usage)`);
  process.exit(1);
}
setLogLevel(logLevel);
if (jsonOutput) {
  setStderr(true);
  setJsonMode(true);
}

function formatVersion(release: { version?: string } | null | undefined): string {
  return release?.version ? `version: ${release.version}` : "no version set";
}

function formatLinkForLog(link: ReleaseLink): string {
  if (link.label) {
    return link.label;
  }

  try {
    const { hostname } = new URL(link.url);
    return hostname.startsWith("www.") ? hostname.slice(4) : hostname;
  } catch {
    return "unlabeled";
  }
}

function formatLinkSummary(linksToFormat: ReleaseLink[]): string {
  return linksToFormat.length > 0 ? `, links [${linksToFormat.map(formatLinkForLog).join(", ")}]` : "";
}

function formatDocumentsSummary(docs: ReleaseDocument[]): string {
  return docs.length > 0 ? `, documents [${docs.map((d) => d.title).join(", ")}]` : "";
}

function formatReleaseNotesSummary(notes: ReleaseNotes | undefined): string {
  return notes ? `, release notes (${notes.content.length} chars)` : "";
}

function formatDescriptionSummary(description: string | undefined): string {
  return description !== undefined ? `, description (${description.length} chars)` : "";
}

const logEnvironmentSummary = () => {
  info(`linear-release v${getCliVersion()}`);
  if (releaseName) {
    info(`Using custom release name: ${releaseName}`);
  }
  if (releaseVersion) {
    info(`Using custom release version: ${releaseVersion}`);
  }
  for (const warningMessage of cliWarnings) {
    warn(warningMessage);
  }
};

const getDevApiUrl = () => {
  return "http://localhost:8090/graphql";
};

const options: LinearClientOptions = {
  ...{ apiKey: accessKey },
  ...(process.env.NODE_ENV === "development"
    ? {
        apiUrl: getDevApiUrl(),
      }
    : {}),
};

const linearClient = new LinearClient(options);
linearClient.client.setHeader("User-Agent", buildUserAgent());

async function apiRequest<T>(query: string, variables?: Record<string, unknown>): Promise<T> {
  return withRetry(() => linearClient.client.rawRequest(query, variables)) as Promise<T>;
}

/**
 * Adds the merged pull requests GitHub records for scanned commits whose messages
 * name none. A failed lookup is a warning: the release still syncs with what the
 * commit messages name.
 */
async function addPullRequestsFromGithub(
  commits: CommitContext[],
  prNumbers: number[],
  debugSink: DebugSink,
  repoInfo: ResolvedRepoInfo | null,
): Promise<number[]> {
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (!token) {
    throw new Error("--github-pr-lookup needs a GitHub token in GITHUB_TOKEN");
  }
  if (!repoInfo) {
    throw new Error("--github-pr-lookup needs the repository from the git remote");
  }
  const shas = commitsNeedingPullRequestLookup(commits, debugSink.inspectedShas);
  if (shas.length === 0) {
    return prNumbers;
  }
  let found: Map<string, number[]>;
  try {
    found = await findMergedPullRequests(shas, { repoInfo, token });
  } catch (err) {
    warn(
      `GitHub pull request lookup failed; using only pull requests named in commit messages: ${err instanceof Error ? err.message : String(err)}`,
    );
    return prNumbers;
  }
  const all = new Set(prNumbers);
  for (const sha of shas) {
    for (const number of found.get(sha) ?? []) {
      if (all.has(number)) continue;
      all.add(number);
      debugSink.pullRequests.push({ sha, number, value: `merged pull request #${number}`, source: "github_api" });
      verbose(`GitHub: commit ${sha} is in merged pull request #${number}`);
    }
  }
  info(
    `GitHub lookup: ${shas.length} ${pluralize(shas.length, "commit")} without a pull request in the message, ${all.size - prNumbers.length} more ${pluralize(all.size - prNumbers.length, "pull request")} found`,
  );
  return [...all];
}

async function syncCommand(): Promise<{
  release: { id: string; name: string; version?: string; url?: string };
} | null> {
  logEnvironmentSummary();

  const repoInfo = resolveRepoInfo(parseRepoUrl(getRemoteUrl()));

  // Fetch pipeline settings from API
  const pipelineSettings = await getPipelineSettings();

  // CLI --include-paths takes precedence over API includePathPatterns
  let effectiveIncludePaths: string[] | null;
  if (includePaths && includePaths.length > 0) {
    effectiveIncludePaths = includePaths;
    verbose(`Using CLI --include-paths: ${JSON.stringify(effectiveIncludePaths)}`);
    if (pipelineSettings.includePathPatterns.length > 0) {
      verbose(
        `Note: Pipeline has includePathPatterns configured ${JSON.stringify(
          pipelineSettings.includePathPatterns,
        )}, but CLI --include-paths takes precedence`,
      );
    }
  } else if (pipelineSettings.includePathPatterns.length > 0) {
    effectiveIncludePaths = pipelineSettings.includePathPatterns;
    verbose(`Using pipeline includePathPatterns: ${JSON.stringify(effectiveIncludePaths)}`);
  } else {
    effectiveIncludePaths = null;
  }

  const currentCommit = await getCurrentGitInfo();

  if (!currentCommit.commit) {
    throw new Error("Could not get current commit");
  }

  const recentReleases = await getRecentReleases();

  // Forward-only anchor: a rolled-back HEAD must not rewind a release's stored commit, or the
  // next sync would re-scan (and re-attach) work that already shipped.
  const anchorAheadOfHead = findAnchorAheadOfHead(
    recentReleases,
    currentCommit.commit,
    { isAncestor, isBehindAnchor },
    releaseVersion,
  );
  if (anchorAheadOfHead) {
    info(
      `HEAD ${currentCommit.commit.slice(0, 7)} is behind the stored baseline ${anchorAheadOfHead.slice(0, 7)}; leaving the release commit unchanged`,
    );
  }

  const scanBase = getScanBase(recentReleases, currentCommit.commit, releaseVersion, anchorAheadOfHead);
  let latestSha = scanBase.sha;
  let inspectingOnlyCurrentCommit = false;

  if (scanBase.kind === "base-ref") {
    assertBaseRefIsAncestor(scanBase.ref, latestSha, currentCommit.commit, { verifyAncestorReachable });
    const includePathSummary = effectiveIncludePaths?.length
      ? ` with include paths: ${effectiveIncludePaths.join(", ")}`
      : "";
    info(`Scanning ${latestSha.slice(0, 7)}..${currentCommit.commit.slice(0, 7)}${includePathSummary}`);
  } else {
    try {
      ensureCommitAvailable(latestSha);
    } catch (error) {
      if (error instanceof GitFetchTimeoutError) {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      warn(
        `Could not make sha ${latestSha} available in local git history; falling back to current commit only. ${message}`,
      );
      inspectingOnlyCurrentCommit = true;
      latestSha = currentCommit.commit;
    }
  }

  if (latestSha !== currentCommit.commit) {
    const rangeCommitCount = countCommitsInRange(latestSha, currentCommit.commit);
    if (rangeCommitCount !== null) {
      verbose(`Range ${latestSha.slice(0, 7)}..${currentCommit.commit.slice(0, 7)} spans ${rangeCommitCount} commits`);
    }
    const rangeSize = evaluateScanRangeSize(rangeCommitCount, scanBase);
    if (rangeSize.warning) {
      warn(rangeSize.warning);
    }
    if (rangeSize.degradeToCurrentCommit) {
      inspectingOnlyCurrentCommit = true;
      latestSha = currentCommit.commit;
    }
  }

  const commits = await getCommitContextsBetweenShas(latestSha, currentCommit.commit, {
    includePaths: effectiveIncludePaths,
    inspectSingleCommit: scanBase.kind !== "base-ref",
    detectBranchRefs,
  });
  const broadScanWarning = getBroadScanWarning(commits.length, scanBase);
  if (broadScanWarning) {
    warn(broadScanWarning);
  }

  if (inspectingOnlyCurrentCommit) {
    if (commits.length === 0) {
      if (effectiveIncludePaths?.length) {
        verbose(`Current commit (${currentCommit.commit}) does not match the path filter`);
      } else {
        verbose(`Current commit (${currentCommit.commit}) could not be inspected`);
      }
    } else {
      verbose(`Inspecting current commit (${currentCommit.commit})`);
    }
  } else {
    const commitNoun = effectiveIncludePaths?.length ? "matching commit" : "commit";
    if (scanBase.kind === "base-ref") {
      info(`Found ${commits.length} ${pluralize(commits.length, commitNoun)} in requested range`);
    } else if (latestSha === currentCommit.commit) {
      info(
        `Inspected current commit ${currentCommit.commit.slice(0, 7)}; found ${commits.length} ${pluralize(commits.length, commitNoun)}`,
      );
    } else {
      info(
        `Found ${commits.length} ${pluralize(commits.length, commitNoun)} between ${latestSha.slice(0, 7)} and ${currentCommit.commit.slice(0, 7)}`,
      );
    }
  }

  if (commits.length === 0) {
    const reason = effectiveIncludePaths?.length
      ? `No matching commits found for include paths: ${effectiveIncludePaths.join(", ")}`
      : scanBase.kind === "base-ref"
        ? "No commits found in the requested range"
        : "No commits found in the computed range";
    if (!shouldCreateReleaseForScan(commits.length, scanBase)) {
      info(`${reason}. Skipping release creation.`);
      return null;
    }
    info(`${reason}. Syncing release anyway because --base-ref was provided to establish the baseline.`);
  }

  // git log returns newest-first; scanCommits needs chronological (oldest-first) for last-write-wins
  commits.reverse();

  const {
    issueReferences,
    revertedIssueReferences,
    prNumbers: messagePrNumbers,
    debugSink,
  } = scanCommits(commits, {
    includePaths: effectiveIncludePaths,
    includeSubjects,
    issuePattern,
  });

  const prNumbers = githubPrLookup
    ? await addPullRequestsFromGithub(commits, messagePrNumbers, debugSink, repoInfo)
    : messagePrNumbers;

  verbose(`Debug sink: ${JSON.stringify(debugSink, null, 2)}`);

  if (revertedIssueReferences.length > 0) {
    info(`Reverted issue keys: ${revertedIssueReferences.map((f) => f.identifier).join(", ")}`);
  }

  const issueIds = issueReferences.map((f) => f.identifier);
  const parts: string[] = [];
  if (issueIds.length > 0) parts.push(`issues [${issueIds.join(", ")}]`);
  if (prNumbers.length > 0) parts.push(`pull requests [${prNumbers.map((n) => `#${n}`).join(", ")}]`);
  const scanned = parts.length > 0 ? parts.join(", ") : "no new issues or pull requests";

  if (dryRun) {
    const targetName = releaseName ?? "(server-assigned)";
    const versionPart = releaseVersion ? `version: ${releaseVersion}` : "no version set";
    info(
      `[dry-run] Would sync release ${targetName} (${versionPart}): ${scanned}${formatDescriptionSummary(releaseDescription)}${formatLinkSummary(links)}${formatDocumentsSummary(documents)}${formatReleaseNotesSummary(releaseNotes)}`,
    );
    return null;
  }

  const release = await syncRelease(
    issueReferences,
    revertedIssueReferences,
    prNumbers,
    repoInfo,
    debugSink,
    links,
    documents,
    releaseNotes,
    releaseDescription,
    {
      preserveStoredCommitSha: Boolean(anchorAheadOfHead),
    },
  );
  info(
    `Synced to release ${release.name} (${formatVersion(release)}): ${scanned}${formatDescriptionSummary(releaseDescription)}${formatLinkSummary(links)}${formatDocumentsSummary(documents)}${formatReleaseNotesSummary(releaseNotes)}`,
  );
  if (scanBase.kind === "base-ref") {
    info(`Stored release baseline: ${(release.commitSha ?? currentCommit.commit).slice(0, 7)}`);
  }

  return {
    release: {
      id: release.id,
      name: release.name,
      version: release.version,
      url: release.url,
    },
  };
}

async function completeCommand(): Promise<{
  release: { id: string; name: string; version?: string; url?: string };
} | null> {
  logEnvironmentSummary();

  const currentCommit = await getCurrentGitInfo();
  const commitSha = currentCommit.commit;

  if (dryRun) {
    const targetName = releaseName ?? "(current release)";
    const versionPart = releaseVersion ? `version: ${releaseVersion}` : "no version set";
    info(
      `[dry-run] Would complete release ${targetName} (${versionPart})${formatDescriptionSummary(releaseDescription)}${formatLinkSummary(links)}${formatDocumentsSummary(documents)}${formatReleaseNotesSummary(releaseNotes)}`,
    );
    return null;
  }

  const result = await completeRelease({
    name: releaseName,
    version: releaseVersion,
    commitSha: commitSha ?? undefined,
    links,
    documents,
    releaseNotes,
    description: releaseDescription,
  });
  if (result.success) {
    info(
      `Completed release ${result.release?.name ?? "(unknown)"} (${formatVersion(result.release)})${formatDescriptionSummary(releaseDescription)}${formatLinkSummary(links)}${formatDocumentsSummary(documents)}${formatReleaseNotesSummary(releaseNotes)}`,
    );
  } else {
    throw new Error("Failed to complete release");
  }

  return result.release
    ? {
        release: {
          id: result.release.id,
          name: result.release.name,
          version: result.release.version,
          url: result.release.url,
        },
      }
    : null;
}

async function updateCommand(): Promise<{
  release: { id: string; name: string; version?: string; url?: string };
} | null> {
  logEnvironmentSummary();

  if (!stageName) {
    throw new Error("--stage=<stage-name> is required for the update command");
  }

  if (dryRun) {
    const targetName = releaseName ?? "(current release)";
    const versionPart = releaseVersion ? `version: ${releaseVersion}` : "no version set";
    info(
      `[dry-run] Would update release ${targetName} (${versionPart}) to stage ${stageName}${formatDescriptionSummary(releaseDescription)}${formatLinkSummary(links)}${formatDocumentsSummary(documents)}${formatReleaseNotesSummary(releaseNotes)}`,
    );
    return null;
  }

  let result;
  try {
    result = await updateReleaseByPipeline({
      stage: stageName,
      version: releaseVersion,
      name: releaseName,
      description: releaseDescription,
      links,
      documents,
      releaseNotes,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    throw new Error(`Failed to update release: ${message}`);
  }

  if (result.success) {
    info(
      `Updated release ${result.release?.name ?? "(unknown)"} (${formatVersion(result.release)}) to stage ${result.release?.stageName}${formatDescriptionSummary(releaseDescription)}${formatLinkSummary(links)}${formatDocumentsSummary(documents)}${formatReleaseNotesSummary(releaseNotes)}`,
    );
  } else {
    throw new Error("Failed to update release");
  }

  return result.release
    ? {
        release: {
          id: result.release.id,
          name: result.release.name,
          version: result.release.version,
          url: result.release.url,
        },
      }
    : null;
}

async function getRecentReleases(): Promise<Release[]> {
  // Pin the limit explicitly rather than relying on the server default — the
  // walk's correctness depends on the right ancestor being in this page, so
  // the cap is a meaningful contract, not an implementation detail.
  const response = await apiRequest<AccessKeyRecentReleasesResponse>(
    `
    query recentReleasesByAccessKey($limit: Int) {
      recentReleasesByAccessKey(limit: $limit) {
        id
        name
        version
        createdAt
        commitSha
      }
    }
  `,
    { limit: 20 },
  );

  return response.data.recentReleasesByAccessKey;
}

function getScanBase(
  candidates: Release[],
  currentSha: string,
  syncingVersion?: string,
  anchorAheadOfHead?: string,
): ScanBase {
  if (baseRef) {
    let resolvedSha: string;
    try {
      resolvedSha = resolveCommitRef(baseRef);
    } catch (e) {
      if (e instanceof GitFetchTimeoutError) {
        throw e;
      }
      const detail = e instanceof Error ? e.message : String(e);
      throw new Error(`Invalid --base-ref: ${detail}`);
    }
    info(`Using --base-ref ${baseRef} (${resolvedSha.slice(0, 7)}); skipping automatic baseline selection`);
    return { kind: "base-ref", sha: resolvedSha, ref: baseRef };
  }

  const scanBase = selectAutomaticScanBase(
    candidates,
    currentSha,
    // Already proven not to be an ancestor of HEAD; re-checking it would deepen the clone again.
    { verifyAncestorReachable: (sha, headSha) => sha !== anchorAheadOfHead && verifyAncestorReachable(sha, headSha) },
    undefined,
    syncingVersion,
  );
  if (scanBase.kind !== "first-sync") {
    return scanBase;
  }

  if (scanBase.candidatesConsidered === 0) {
    verbose("No recent releases found; assuming first sync");
  }
  // For a merge HEAD the issue keys live on HEAD^2's branch, not on HEAD
  // itself, so HEAD-only would miss them. Non-merge HEAD carries its own key.
  if (scanBase.sha !== currentSha) {
    verbose(`Merge HEAD: using HEAD^1 (${scanBase.sha}) as the scan boundary`);
  } else {
    verbose("Inspecting current commit only");
  }
  return scanBase;
}

async function getPipelineSettings(): Promise<{
  includePathPatterns: string[];
}> {
  const response = await apiRequest<AccessKeyPipelineSettingsResponse>(
    `
    query pipelineSettingsByAccessKey {
      releasePipelineByAccessKey {
        includePathPatterns
      }
    }
  `,
  );

  return {
    includePathPatterns: response.data.releasePipelineByAccessKey.includePathPatterns ?? [],
  };
}

async function syncRelease(
  issueReferences: IssueReference[],
  revertedIssueReferences: IssueReference[],
  prNumbers: number[],
  repoInfo: ResolvedRepoInfo | null,
  debugSink: DebugSink,
  releaseLinks: ReleaseLink[],
  releaseDocuments: ReleaseDocument[],
  releaseNotesValue: ReleaseNotes | undefined,
  description: string | undefined,
  options: { preserveStoredCommitSha: boolean },
): Promise<Release> {
  const currentSha = await getCurrentGitInfo().commit;
  if (!currentSha) {
    throw new Error("Could not get current commit");
  }

  if (prNumbers.length > 0 && !repoInfo) {
    throw new Error("Repository info is required to sync a release with pull request references");
  }

  const { owner, name } = repoInfo ?? {};

  const response = await apiRequest<AccessKeySyncReleaseResponse>(
    `
    mutation syncReleaseByAccessKey($input: ReleaseSyncInputBase!) {
      releaseSyncByAccessKey(input: $input) {
        success
        release {
          id
          name
          url
          version
          commitSha
          createdAt
        }
      }
    }
    `,
    {
      input: {
        name: releaseName,
        version: releaseVersion,
        description,
        commitSha: currentSha,
        preserveStoredCommitSha: options.preserveStoredCommitSha,
        issueReferences,
        revertedIssueReferences: revertedIssueReferences.length > 0 ? revertedIssueReferences : undefined,
        links: releaseLinks.length > 0 ? releaseLinks : undefined,
        documents: releaseDocuments.length > 0 ? releaseDocuments : undefined,
        releaseNotes: releaseNotesValue,
        pullRequestReferences: prNumbers.map((number) => ({
          repositoryOwner: owner,
          repositoryName: name,
          number,
        })),
        repository: repoInfo
          ? {
              owner: repoInfo.owner,
              name: repoInfo.name,
              provider: repoInfo.provider,
              url: repoInfo.url,
            }
          : undefined,
        debugSink,
      },
    },
  );

  if (!response.data?.releaseSyncByAccessKey?.release) {
    throw new Error("Failed to sync release");
  }

  return response.data.releaseSyncByAccessKey.release;
}

async function completeRelease(options: {
  name?: string;
  version?: string;
  commitSha?: string;
  links: ReleaseLink[];
  documents: ReleaseDocument[];
  releaseNotes?: ReleaseNotes;
  description?: string;
}): Promise<{
  success: boolean;
  release: { id: string; name: string; version?: string; url?: string } | null;
}> {
  const {
    name,
    version,
    commitSha,
    links: releaseLinks,
    documents: releaseDocuments,
    releaseNotes: notesValue,
    description,
  } = options;

  const response = await apiRequest<AccessKeyCompleteReleaseResponse>(
    `
    mutation releaseCompleteByAccessKey($input: ReleaseCompleteInputBase!) {
      releaseCompleteByAccessKey(input: $input) {
        success
        release {
          id
          name
          version
          url
        }
      }
    }
    `,
    {
      input: {
        name,
        version,
        description,
        commitSha,
        links: releaseLinks.length > 0 ? releaseLinks : undefined,
        documents: releaseDocuments.length > 0 ? releaseDocuments : undefined,
        releaseNotes: notesValue,
      },
    },
  );

  return response.data.releaseCompleteByAccessKey;
}

async function updateReleaseByPipeline(options: {
  stage?: string;
  version?: string;
  name?: string;
  description?: string;
  links: ReleaseLink[];
  documents: ReleaseDocument[];
  releaseNotes?: ReleaseNotes;
}): Promise<{
  success: boolean;
  release: {
    id: string;
    name: string;
    version?: string;
    url?: string;
    stageName: string;
  } | null;
}> {
  const {
    stage,
    version,
    name,
    description,
    links: releaseLinks,
    documents: releaseDocuments,
    releaseNotes: notesValue,
  } = options;
  const response = await apiRequest<AccessKeyUpdateByPipelineResponse>(
    `
    mutation releaseUpdateByPipelineByAccessKey($input: ReleaseUpdateByPipelineInputBase!) {
      releaseUpdateByPipelineByAccessKey(input: $input) {
        success
        release {
          id
          name
          version
          url
          stage {
            name
          }
        }
      }
    }
    `,
    {
      input: {
        stage,
        version,
        name,
        description,
        links: releaseLinks.length > 0 ? releaseLinks : undefined,
        documents: releaseDocuments.length > 0 ? releaseDocuments : undefined,
        releaseNotes: notesValue,
      },
    },
  );

  const result = response.data.releaseUpdateByPipelineByAccessKey;
  return {
    success: result.success,
    release: result.release
      ? {
          id: result.release.id,
          name: result.release.name,
          version: result.release.version,
          url: result.release.url,
          stageName: result.release.stage?.name ?? "(unknown)",
        }
      : null,
  };
}

async function main() {
  assertGitAvailable();

  let result: {
    release: { id: string; name: string; version?: string; url?: string };
  } | null = null;

  switch (command) {
    case "sync":
      result = await syncCommand();
      break;
    case "complete":
      result = await completeCommand();
      break;
    case "update":
      result = await updateCommand();
      break;
    default:
      error(`Unknown command "${command}" (available: sync, complete, update)`);
      process.exit(1);
  }

  if (jsonOutput) {
    console.log(JSON.stringify(result ?? { release: null }));
  }
}

const timeoutMs = timeoutSeconds * 1000;
const timeout = setTimeout(() => {
  error(
    `Error: Operation timed out after ${timeoutSeconds}s. This may indicate a large repository or slow network. Use --timeout=<seconds> to increase the limit.`,
  );
  process.exit(1);
}, timeoutMs);
timeout.unref();
setFetchDeadline(Date.now() + timeoutMs);

main()
  .catch((e) => {
    if (e instanceof ConfigurationError && jsonOutput) {
      process.stderr.write(`${JSON.stringify({ error: e.code, message: e.message })}\n`);
    } else {
      error(`Error: ${e.message}`);
    }
    process.exit(e instanceof ConfigurationError ? 2 : 1);
  })
  .finally(() => {
    clearTimeout(timeout);
  });
