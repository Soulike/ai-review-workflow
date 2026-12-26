import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { DEFAULT_HOOK_SCRIPT_PATH } from "./lib/agent-guardrails.ts";
import { DEFAULT_CONSUMER_CHECKLISTS_DIR } from "./lib/checklists.ts";
import { decodeVerifiedPriorBaseline } from "./lib/comment-memory.ts";
import {
  DEFAULT_REVIEW_BASELINE_OUTPUT,
  prepareReview,
} from "./lib/prepare-review.ts";
import { readReviewTarget } from "./lib/review-target.ts";

function resolveHomeDir(): string {
  const fromEnv = process.env.HOME?.trim();
  return fromEnv && fromEnv.length > 0 ? fromEnv : os.homedir();
}

function readForceFull(value: string | undefined): boolean {
  if (value === undefined || value === "false") {
    return false;
  }
  if (value === "true") {
    return true;
  }
  throw new Error('AI_REVIEW_FORCE_FULL must be "true" or "false".');
}

try {
  const { values } = parseArgs({
    options: {
      "repository-root": { type: "string" },
      "workspace-root": { type: "string" },
      "staging-checklists-dir": { type: "string" },
      "review-prompt-output": { type: "string" },
      "diff-summary-output": { type: "string" },
      "review-baseline-output": { type: "string" },
      "comment-memory-dir": { type: "string" },
      "trusted-bot-login": { type: "string" },
      "force-full": { type: "boolean" },
      "skip-comment-memory": { type: "boolean" },
    },
  });
  const repositoryRoot = values["repository-root"];
  if (!repositoryRoot) {
    throw new Error("--repository-root is required.");
  }

  const workspaceRoot = values["workspace-root"];
  const commentMemoryDir = values["comment-memory-dir"];
  const trustedBotLogin =
    values["trusted-bot-login"] ?? process.env.AI_REVIEW_TRUSTED_BOT_LOGIN;
  const forceFull =
    values["force-full"] ?? readForceFull(process.env.AI_REVIEW_FORCE_FULL);
  const skipCommentMemory = values["skip-comment-memory"] === true;
  const verifiedBaseline = skipCommentMemory
    ? process.env.AI_REVIEW_VERIFIED_PRIOR_BASELINE
    : undefined;
  const apiBaseUrl = process.env.GITHUB_API_URL;
  const reviewPromptOutput =
    values["review-prompt-output"] ?? "/tmp/gh-aw/repository-review-prompt.md";
  const diffSummaryOutput =
    values["diff-summary-output"] ?? "/tmp/gh-aw/diff-summary.txt";
  const reviewBaselineOutput =
    values["review-baseline-output"] ?? DEFAULT_REVIEW_BASELINE_OUTPUT;
  const prepared = await prepareReview(
    repositoryRoot,
    {
      model: process.env.AI_REVIEW_MODEL,
      reasoningEffort: process.env.AI_REVIEW_REASONING_EFFORT,
      reviewPromptPath: process.env.AI_REVIEW_PROMPT_PATH,
    },
    readReviewTarget(),
    process.env.GITHUB_TOKEN ?? "",
    {
      repository:
        process.env.AI_REVIEW_REPOSITORY ?? process.env.GITHUB_REPOSITORY ?? "",
      ...(apiBaseUrl !== undefined ? { apiBaseUrl } : {}),
      ...(commentMemoryDir !== undefined ? { commentMemoryDir } : {}),
      ...(trustedBotLogin !== undefined ? { trustedBotLogin } : {}),
    },
    {
      forceFull,
      skipCommentMemory,
      ...(verifiedBaseline === undefined
        ? {}
        : {
            verifiedPriorBaseline:
              decodeVerifiedPriorBaseline(verifiedBaseline),
          }),
      consumerChecklists: {
        checklistsPath: process.env.AI_REVIEW_CHECKLISTS_PATH,
        stagingChecklistsDir:
          values["staging-checklists-dir"] ?? DEFAULT_CONSUMER_CHECKLISTS_DIR,
      },
      guardrails: {
        hookConfigPath: path.join(
          resolveHomeDir(),
          ".copilot",
          "hooks",
          "ai-review-guardrails.json",
        ),
        hookScriptPath: DEFAULT_HOOK_SCRIPT_PATH,
        ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
      },
    },
  );
  await mkdir(path.dirname(reviewPromptOutput), { recursive: true });
  await writeFile(reviewPromptOutput, prepared.repositoryReviewPrompt, "utf8");
  await mkdir(path.dirname(diffSummaryOutput), { recursive: true });
  await writeFile(diffSummaryOutput, prepared.diffSummary, "utf8");
  await mkdir(path.dirname(reviewBaselineOutput), { recursive: true });
  await writeFile(
    reviewBaselineOutput,
    `${JSON.stringify(prepared.reviewBaseline, null, 2)}\n`,
    "utf8",
  );

  const stagedCount = prepared.consumerChecklists?.checklists.length ?? 0;
  const checklistSummary =
    stagedCount > 0
      ? `and staged ${stagedCount} additive consumer review checklist(s)`
      : "with no custom consumer review checklists";
  console.log(
    `Verified exact review revisions (merge-base ${prepared.mergeBaseSha.slice(0, 7)}) ${checklistSummary}.`,
  );
  if (prepared.forceFull) {
    console.log("force-full: true");
  }
} catch (error) {
  console.error(
    error instanceof Error ? error.message : "Failed to prepare review.",
  );
  process.exitCode = 1;
}
