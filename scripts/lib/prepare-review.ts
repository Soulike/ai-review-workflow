import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  prepareChecklists,
  type ChecklistPreparationOptions,
  type StagedChecklistsResult,
} from "./checklists.ts";
import {
  loadReviewSettings,
  type ReviewSettings,
  type ReviewSettingsInput,
} from "./review-settings.ts";
import type { ReviewTarget } from "./review-target.ts";

const executeFile = promisify(execFile);
const DIFF_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

export type PreparedReview = ReviewSettings & {
  readonly diffSummary: string;
};

export type PreparedReviewWithChecklists = PreparedReview & {
  readonly checklists: StagedChecklistsResult;
};

function formatDiffSummary(target: ReviewTarget, rawDiffStat: string): string {
  const trimmed = rawDiffStat.trim();
  return [
    `Base SHA: ${target.baseSha}`,
    `Head SHA: ${target.expectedHeadSha}`,
    `Comparison: ${target.baseSha}..${target.expectedHeadSha}`,
    "",
    trimmed.length > 0 ? trimmed : "(no file changes)",
    "",
  ].join("\n");
}

export async function prepareReview(
  repositoryRoot: string,
  inputs: ReviewSettingsInput,
  target: ReviewTarget,
  token: string,
): Promise<PreparedReview>;
export async function prepareReview(
  repositoryRoot: string,
  inputs: ReviewSettingsInput,
  target: ReviewTarget,
  token: string,
  checklists: ChecklistPreparationOptions,
): Promise<PreparedReviewWithChecklists>;
export async function prepareReview(
  repositoryRoot: string,
  inputs: ReviewSettingsInput,
  target: ReviewTarget,
  token: string,
  checklists?: ChecklistPreparationOptions,
): Promise<PreparedReview | PreparedReviewWithChecklists> {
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
  const rawDiffStat = await git(
    "-c",
    "core.quotepath=false",
    "diff",
    "--stat=120",
    "--summary",
    target.baseSha,
    target.expectedHeadSha,
  );
  const prepared: PreparedReview = {
    ...settings,
    diffSummary: formatDiffSummary(target, rawDiffStat),
  };
  if (checklists === undefined) {
    return prepared;
  }
  const staged = await prepareChecklists(repositoryRoot, checklists);
  return { ...prepared, checklists: staged };
}
