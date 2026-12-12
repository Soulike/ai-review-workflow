import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  prepareAgentGuardrails,
  validateWorkspaceCleanupTargets,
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
const DEFAULT_REPOSITORY_REVIEW_PROMPT =
  "No additional repository review criteria.\n";

export type PrepareReviewCommentMemoryOptions = {
  readonly repository: string;
  readonly apiBaseUrl?: string;
  readonly commentMemoryDir?: string;
};

export type PrepareReviewOptions = {
  readonly consumerChecklists?: ConsumerChecklistStagingOptions;
  readonly guardrails?: AgentGuardrailsOptions;
};

export type PreparedReview = ReviewSettings & {
  readonly mergeBaseSha: string;
  readonly diffSummary: string;
  readonly repositoryReviewPrompt: string;
  readonly commentMemory: CommentMemoryVerificationResult;
  readonly consumerChecklists: StagedConsumerChecklistsResult | null;
  readonly guardrails: PreparedAgentGuardrails | null;
};

function formatDiffSummary(
  target: ReviewTarget,
  mergeBaseSha: string,
  rawDiffStat: string,
): string {
  const trimmed = rawDiffStat.trim();
  return [
    `Base SHA: ${target.baseSha}`,
    `Merge Base SHA: ${mergeBaseSha}`,
    `Head SHA: ${target.expectedHeadSha}`,
    `Comparison: ${mergeBaseSha}..${target.expectedHeadSha}`,
    "",
    trimmed.length > 0 ? trimmed : "(no file changes)",
    "",
  ].join("\n");
}

function renderRepositoryReviewPrompt(
  reviewPromptContent: string | null,
  consumerChecklistsIndex: string | null,
): string {
  const baseContent = reviewPromptContent ?? DEFAULT_REPOSITORY_REVIEW_PROMPT;
  if (consumerChecklistsIndex === null) {
    return baseContent;
  }
  const trimmedBase = baseContent.trimEnd();
  if (trimmedBase.length === 0) {
    return consumerChecklistsIndex;
  }
  return `${trimmedBase}\n\n${consumerChecklistsIndex}`;
}

async function resolveMergeBase(
  git: (...args: string[]) => Promise<string>,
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
  const header = Buffer.from(`x-access-token:${token}`).toString("base64");
  await executeFile(
    "git",
    [
      "-C",
      repositoryRoot,
      "fetch",
      "--no-tags",
      "origin",
      `refs/pull/${target.prNumber}/head`,
    ],
    {
      env: {
        ...process.env,
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "http.extraheader",
        GIT_CONFIG_VALUE_0: `Authorization: Basic ${header}`,
      },
    },
  );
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
  const verifiedCommentMemory = await verifyAndCleanCommentMemory({
    repository: commentMemory.repository,
    prNumber: target.prNumber,
    token,
    ...(commentMemory.apiBaseUrl !== undefined
      ? { apiBaseUrl: commentMemory.apiBaseUrl }
      : {}),
    ...(commentMemory.commentMemoryDir !== undefined
      ? { commentMemoryDir: commentMemory.commentMemoryDir }
      : {}),
  });
  const rawDiffStat = await git(
    "-c",
    "core.quotepath=false",
    "diff",
    "--stat=120",
    "--summary",
    mergeBaseSha,
    target.expectedHeadSha,
  );

  // Validate workspace containment before mutating checklist staging or hooks.
  if (options?.guardrails?.workspaceRoot !== undefined) {
    await validateWorkspaceCleanupTargets(
      options.guardrails.workspaceRoot,
      repositoryRoot,
    );
  }

  const consumerChecklists =
    options?.consumerChecklists !== undefined
      ? await stageConsumerChecklists(
          repositoryRoot,
          options.consumerChecklists,
        )
      : null;
  const guardrails =
    options?.guardrails !== undefined
      ? await prepareAgentGuardrails(repositoryRoot, options.guardrails)
      : null;

  return {
    ...settings,
    mergeBaseSha,
    diffSummary: formatDiffSummary(target, mergeBaseSha, rawDiffStat),
    repositoryReviewPrompt: renderRepositoryReviewPrompt(
      settings.reviewPrompt?.content ?? null,
      consumerChecklists?.indexSection ?? null,
    ),
    commentMemory: verifiedCommentMemory,
    consumerChecklists,
    guardrails,
  };
}
