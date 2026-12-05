import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  verifyAndCleanCommentMemory,
  type CommentMemoryVerificationResult,
} from "./comment-memory.ts";
import {
  loadReviewSettings,
  type ReviewSettings,
  type ReviewSettingsInput,
} from "./review-settings.ts";
import {
  prepareSpecialists,
  type SpecialistPreparationOptions,
  type StagedSpecialistsResult,
} from "./reviewers.ts";
import type { ReviewTarget } from "./review-target.ts";

const executeFile = promisify(execFile);

export type PrepareReviewCommentMemoryOptions = {
  readonly repository: string;
  readonly apiBaseUrl?: string;
  readonly commentMemoryDir?: string;
};

export type PreparedReview = ReviewSettings & {
  readonly commentMemory: CommentMemoryVerificationResult;
};

export type PreparedReviewWithSpecialists = PreparedReview & {
  readonly specialists: StagedSpecialistsResult;
};

export async function prepareReview(
  repositoryRoot: string,
  inputs: ReviewSettingsInput,
  target: ReviewTarget,
  token: string,
  commentMemory: PrepareReviewCommentMemoryOptions,
): Promise<PreparedReview>;
export async function prepareReview(
  repositoryRoot: string,
  inputs: ReviewSettingsInput,
  target: ReviewTarget,
  token: string,
  commentMemory: PrepareReviewCommentMemoryOptions,
  specialists: SpecialistPreparationOptions,
): Promise<PreparedReviewWithSpecialists>;
export async function prepareReview(
  repositoryRoot: string,
  inputs: ReviewSettingsInput,
  target: ReviewTarget,
  token: string,
  commentMemory: PrepareReviewCommentMemoryOptions,
  specialists?: SpecialistPreparationOptions,
): Promise<PreparedReview | PreparedReviewWithSpecialists> {
  const settings = await loadReviewSettings(inputs, repositoryRoot);
  const git = async (...args: string[]) =>
    (await executeFile("git", ["-C", repositoryRoot, ...args])).stdout.trim();
  if ((await git("rev-parse", "HEAD")) !== target.baseSha) {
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
  if ((await git("rev-parse", "FETCH_HEAD")) !== target.expectedHeadSha) {
    throw new Error(
      "Pull-request head changed before review; request a fresh run.",
    );
  }
  await git("cat-file", "-e", `${target.expectedHeadSha}^{commit}`);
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
  if (specialists === undefined) {
    return { ...settings, commentMemory: verifiedCommentMemory };
  }
  const staged = await prepareSpecialists(repositoryRoot, specialists);
  return {
    ...settings,
    commentMemory: verifiedCommentMemory,
    specialists: staged,
  };
}
