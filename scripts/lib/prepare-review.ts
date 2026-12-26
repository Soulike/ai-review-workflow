import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  applyAgentGuardrails,
  planAgentGuardrails,
  type AgentGuardrailsOptions,
  type PreparedAgentGuardrails,
} from "./agent-guardrails.ts";
import {
  stageConsumerChecklists,
  type ConsumerChecklistStagingOptions,
  type StagedConsumerChecklistsResult,
} from "./checklists.ts";
import {
  verifyAndCleanCommentMemory,
  type CommentMemoryVerificationResult,
  type VerifiedPriorBaseline,
} from "./comment-memory.ts";
import {
  loadReviewSettings,
  type ReviewSettings,
  type ReviewSettingsInput,
} from "./review-settings.ts";
import type { ReviewTarget } from "./review-target.ts";

const executeFile = promisify(execFile);
const DIFF_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const FULL_SHA_PATTERN = /^[0-9a-f]{40}$/u;
type Git = (...args: string[]) => Promise<string>;
const DEFAULT_REPOSITORY_REVIEW_PROMPT =
  "No additional repository review criteria.\n";
const FORCED_FULL_REVIEW_SECTION = [
  "## Forced full review",
  "",
  "force-full: true",
  "",
  "The explicit /review full request is active. Execute a full three-dot merge-base..head review of the pull-request contribution, not an incremental review. Rebuild review memory fresh on completion only (write ai-review-state.md then); leave prior memory untouched if the review is incomplete, fails, or is cancelled.",
  "",
].join("\n");

export type PrepareReviewCommentMemoryOptions = {
  readonly repository: string;
  readonly apiBaseUrl?: string;
  readonly commentMemoryDir?: string;
  readonly trustedBotLogin?: string;
};

export type PrepareReviewOptions = {
  readonly consumerChecklists?: ConsumerChecklistStagingOptions;
  readonly guardrails?: AgentGuardrailsOptions;
  readonly trustedBotLogin?: string;
  readonly forceFull?: boolean;
  readonly skipCommentMemory?: boolean;
  readonly verifiedPriorBaseline?: VerifiedPriorBaseline;
};

export const DEFAULT_REVIEW_BASELINE_OUTPUT = "/tmp/gh-aw/review-baseline.json";

export type PreparedIncrementalBaseline =
  | {
      readonly status: "eligible";
      readonly priorMergeBaseSha: string;
      readonly priorReviewedHeadSha: string;
      readonly baseTree: string;
      readonly comparison: string;
      readonly deltaEmpty: boolean;
      readonly sameFileUpstreamOverlaps: readonly string[];
    }
  | {
      readonly status: "fallback-full";
      readonly reason: string;
    };

export type ReviewBaseline = {
  readonly baseSha: string;
  readonly mergeBaseSha: string;
  readonly headSha: string;
  readonly comparison: string;
  readonly forceFull: boolean;
  readonly incremental: PreparedIncrementalBaseline | null;
};

export type PreparedReview = ReviewSettings & {
  readonly mergeBaseSha: string;
  readonly reviewBaseline: ReviewBaseline;
  readonly diffSummary: string;
  readonly forceFull: boolean;
  readonly repositoryReviewPrompt: string;
  readonly commentMemory: Omit<
    CommentMemoryVerificationResult,
    "priorBaseline"
  >;
  readonly consumerChecklists: StagedConsumerChecklistsResult | null;
  readonly guardrails: PreparedAgentGuardrails | null;
};

type IncrementalComputation = {
  readonly baseline: PreparedIncrementalBaseline;
  readonly diffStat: string | null;
};

function formatDiffSummary(
  baseline: ReviewBaseline,
  rawDiffStat: string,
  incrementalDiffStat: string | null,
): string {
  const lines = [
    `Base SHA: ${baseline.baseSha}`,
    `Merge Base SHA: ${baseline.mergeBaseSha}`,
    `Head SHA: ${baseline.headSha}`,
    `Comparison: ${baseline.comparison}`,
    "",
    rawDiffStat.trim() || "(no file changes)",
    "",
  ];
  if (
    baseline.incremental?.status === "eligible" &&
    incrementalDiffStat !== null
  ) {
    lines.push(
      `Incremental Comparison: ${baseline.incremental.comparison}`,
      "",
      incrementalDiffStat.trim() || "(no file changes)",
      "",
    );
  }
  return lines.join("\n");
}

function diffStat(git: Git, before: string, after: string): Promise<string> {
  return git(
    "-c",
    "core.quotepath=false",
    "diff",
    "--stat=120",
    "--summary",
    before,
    after,
  );
}

async function hasCommit(git: Git, sha: string): Promise<boolean> {
  return (await git("cat-file", "-t", sha).catch(() => "")).trim() === "commit";
}

function fullReviewFallback(reason: string): IncrementalComputation {
  return { baseline: { status: "fallback-full", reason }, diffStat: null };
}

async function mergeTreeSafetyError(git: Git): Promise<string | null> {
  try {
    await git(
      "config",
      "--name-only",
      "--get-regexp",
      String.raw`^merge\..*\.driver$`,
    );
    return "custom Git merge drivers configured";
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === 1
      ? null
      : "could not verify Git merge driver configuration";
  }
}

async function sameFileUpstreamOverlaps(
  git: Git,
  priorMergeBase: string,
  mergeBase: string,
  head: string,
): Promise<readonly string[]> {
  const upstreamPaths = await git(
    "diff",
    "--name-only",
    "-z",
    priorMergeBase,
    mergeBase,
  );
  const prPaths = new Set(
    (await git("diff", "--name-only", "-z", mergeBase, head)).split("\0"),
  );
  return upstreamPaths
    .split("\0")
    .filter((file) => file !== "" && prPaths.has(file))
    .sort();
}

async function computeIncrementalBaseline(
  git: Git,
  fetchReviewedHead: (sha: string) => Promise<void>,
  prior: VerifiedPriorBaseline,
  mergeBaseSha: string,
  headSha: string,
  forceFull: boolean,
): Promise<IncrementalComputation> {
  if (forceFull) {
    return fullReviewFallback("explicit full review");
  }
  if (prior.status === "missing") {
    return fullReviewFallback("no prior review memory");
  }
  if (prior.status === "invalid") {
    return fullReviewFallback(
      "missing or invalid prior merge_base_sha or reviewed_head_sha",
    );
  }
  if (!(await hasCommit(git, prior.reviewedHeadSha))) {
    try {
      await fetchReviewedHead(prior.reviewedHeadSha);
    } catch {
      return fullReviewFallback("prior reviewed head unavailable");
    }
    if (!(await hasCommit(git, prior.reviewedHeadSha))) {
      return fullReviewFallback("prior reviewed head unavailable");
    }
  }
  if (!(await hasCommit(git, prior.mergeBaseSha))) {
    return fullReviewFallback("prior merge base unavailable");
  }
  try {
    await git("merge-base", "--is-ancestor", prior.mergeBaseSha, mergeBaseSha);
  } catch {
    return fullReviewFallback(
      "prior merge base is not an ancestor of the current merge base",
    );
  }
  const mergeBaseAdvanced = prior.mergeBaseSha !== mergeBaseSha;
  if (mergeBaseAdvanced) {
    const safetyError = await mergeTreeSafetyError(git);
    if (safetyError !== null) {
      return fullReviewFallback(safetyError);
    }
  }
  let baseTree: string;
  try {
    baseTree = (
      mergeBaseAdvanced
        ? await git(
            "-c",
            "merge.renormalize=false",
            "merge-tree",
            "--write-tree",
            "--no-messages",
            `--merge-base=${prior.mergeBaseSha}`,
            prior.reviewedHeadSha,
            mergeBaseSha,
          )
        : await git("rev-parse", `${prior.reviewedHeadSha}^{tree}`)
    ).trim();
  } catch {
    return fullReviewFallback(
      mergeBaseAdvanced
        ? "prior reviewed tree could not be transplanted cleanly"
        : "prior reviewed tree unavailable",
    );
  }
  if (!FULL_SHA_PATTERN.test(baseTree)) {
    return fullReviewFallback("invalid incremental base tree");
  }
  try {
    const headTree = (await git("rev-parse", `${headSha}^{tree}`)).trim();
    const stat = await diffStat(git, baseTree, headSha);
    const overlaps = mergeBaseAdvanced
      ? await sameFileUpstreamOverlaps(
          git,
          prior.mergeBaseSha,
          mergeBaseSha,
          headSha,
        )
      : [];
    return {
      baseline: {
        status: "eligible",
        priorMergeBaseSha: prior.mergeBaseSha,
        priorReviewedHeadSha: prior.reviewedHeadSha,
        baseTree,
        comparison: `${baseTree}..${headSha}`,
        deltaEmpty: baseTree === headTree,
        sameFileUpstreamOverlaps: overlaps,
      },
      diffStat: stat,
    };
  } catch {
    return fullReviewFallback("incremental diff unavailable");
  }
}

function renderRepositoryReviewPrompt(
  reviewPromptContent: string | null,
  consumerChecklistsIndex: string | null,
  forceFull: boolean,
): string {
  const baseContent = reviewPromptContent ?? DEFAULT_REPOSITORY_REVIEW_PROMPT;
  let prompt = baseContent;
  if (consumerChecklistsIndex !== null) {
    const trimmedBase = baseContent.trimEnd();
    prompt =
      trimmedBase.length === 0
        ? consumerChecklistsIndex
        : `${trimmedBase}\n\n${consumerChecklistsIndex}`;
  }
  if (!forceFull) {
    return prompt;
  }
  const separator = prompt.endsWith("\n\n")
    ? ""
    : prompt.endsWith("\n")
      ? "\n"
      : prompt.length === 0
        ? ""
        : "\n\n";
  return `${prompt}${separator}${FORCED_FULL_REVIEW_SECTION}`;
}

async function resolveMergeBase(
  git: Git,
  baseSha: string,
  headSha: string,
): Promise<string> {
  let raw: string;
  try {
    raw = (await git("merge-base", baseSha, headSha)).trim();
  } catch (cause) {
    throw new Error(
      `Failed to resolve a common ancestor (merge-base) between base ${baseSha} and head ${headSha}; cannot compute three-dot pull-request diff.`,
      { cause },
    );
  }
  if (!FULL_SHA_PATTERN.test(raw)) {
    throw new Error(
      `Invalid merge-base SHA "${raw}" resolved between base ${baseSha} and head ${headSha}.`,
    );
  }
  return raw;
}

export async function prepareReview(
  repositoryRoot: string,
  inputs: ReviewSettingsInput,
  target: ReviewTarget,
  token: string,
  commentMemory: PrepareReviewCommentMemoryOptions,
  options?: PrepareReviewOptions,
): Promise<PreparedReview> {
  const settings = await loadReviewSettings(inputs, repositoryRoot);
  const git = async (...args: string[]) =>
    (
      await executeFile("git", ["-C", repositoryRoot, ...args], {
        maxBuffer: DIFF_MAX_BUFFER_BYTES,
      })
    ).stdout;
  if ((await git("rev-parse", "HEAD")).trim() !== target.baseSha) {
    throw new Error("Consumer checkout is not the exact event base.");
  }
  const fetchFromOrigin = async (ref: string, ...flags: string[]) => {
    const header = Buffer.from(`x-access-token:${token}`).toString("base64");
    await executeFile(
      "git",
      [
        "-C",
        repositoryRoot,
        "fetch",
        "--no-tags",
        "--no-recurse-submodules",
        ...flags,
        "origin",
        ref,
      ],
      {
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "http.extraheader",
          GIT_CONFIG_VALUE_0: `Authorization: Basic ${header}`,
        },
      },
    );
  };
  await fetchFromOrigin(`refs/pull/${target.prNumber}/head`);
  if (
    (await git("rev-parse", "FETCH_HEAD")).trim() !== target.expectedHeadSha
  ) {
    throw new Error(
      "Pull-request head changed before review; request a fresh run.",
    );
  }
  await git("cat-file", "-e", `${target.expectedHeadSha}^{commit}`);
  const mergeBaseSha = await resolveMergeBase(
    git,
    target.baseSha,
    target.expectedHeadSha,
  );
  const trustedBotLogin =
    options?.trustedBotLogin ?? commentMemory.trustedBotLogin;
  if (
    options?.trustedBotLogin !== undefined &&
    commentMemory.trustedBotLogin !== undefined &&
    options.trustedBotLogin !== commentMemory.trustedBotLogin
  ) {
    throw new Error("Conflicting trusted bot login options.");
  }
  const verifiedCommentMemory =
    options?.skipCommentMemory === true
      ? null
      : await verifyAndCleanCommentMemory({
          repository: commentMemory.repository,
          prNumber: target.prNumber,
          token,
          ...(trustedBotLogin !== undefined ? { trustedBotLogin } : {}),
          ...(commentMemory.apiBaseUrl !== undefined
            ? { apiBaseUrl: commentMemory.apiBaseUrl }
            : {}),
          ...(commentMemory.commentMemoryDir !== undefined
            ? { commentMemoryDir: commentMemory.commentMemoryDir }
            : {}),
        });
  const rawDiffStat = await diffStat(git, mergeBaseSha, target.expectedHeadSha);
  const forceFull = options?.forceFull ?? false;
  const priorBaseline =
    verifiedCommentMemory?.priorBaseline ?? options?.verifiedPriorBaseline;
  const incrementalComputation =
    priorBaseline === undefined
      ? null
      : await computeIncrementalBaseline(
          git,
          (sha) => fetchFromOrigin(sha, "--no-write-fetch-head"),
          priorBaseline,
          mergeBaseSha,
          target.expectedHeadSha,
          forceFull,
        );
  const reviewBaseline: ReviewBaseline = {
    baseSha: target.baseSha,
    mergeBaseSha,
    headSha: target.expectedHeadSha,
    comparison: `${mergeBaseSha}..${target.expectedHeadSha}`,
    forceFull,
    incremental: incrementalComputation?.baseline ?? null,
  };

  // Validate workspace containment once before mutating checklist staging or hooks.
  const guardrailsPlan =
    options?.guardrails !== undefined
      ? await planAgentGuardrails(repositoryRoot, options.guardrails)
      : null;

  const consumerChecklists =
    options?.consumerChecklists !== undefined
      ? await stageConsumerChecklists(
          repositoryRoot,
          options.consumerChecklists,
        )
      : null;
  const guardrails =
    guardrailsPlan !== null ? await applyAgentGuardrails(guardrailsPlan) : null;

  return {
    ...settings,
    mergeBaseSha,
    reviewBaseline,
    diffSummary: formatDiffSummary(
      reviewBaseline,
      rawDiffStat,
      incrementalComputation?.diffStat ?? null,
    ),
    forceFull,
    repositoryReviewPrompt: renderRepositoryReviewPrompt(
      settings.reviewPrompt?.content ?? null,
      consumerChecklists?.indexSection ?? null,
      forceFull,
    ),
    commentMemory: {
      scannedComments: verifiedCommentMemory?.scannedComments ?? 0,
      removedUnrelatedFiles: verifiedCommentMemory?.removedUnrelatedFiles ?? [],
    },
    consumerChecklists,
    guardrails,
  };
}
