import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { DEFAULT_HOOK_SCRIPT_PATH } from "./lib/checklists.ts";
import { prepareReview } from "./lib/prepare-review.ts";
import { readReviewTarget } from "./lib/review-target.ts";

const DEFAULT_BUILTIN_CHECKLISTS_DIR = fileURLToPath(
  new URL("../checklists", import.meta.url),
);

function resolveHomeDir(): string {
  const fromEnv = process.env.HOME?.trim();
  return fromEnv && fromEnv.length > 0 ? fromEnv : os.homedir();
}

try {
  const { values } = parseArgs({
    options: {
      "repository-root": { type: "string" },
      "workspace-root": { type: "string" },
      "builtin-checklists-dir": { type: "string" },
      "staging-checklists-dir": { type: "string" },
      "checklists-index": { type: "string" },
      "review-prompt-output": { type: "string" },
      "diff-summary-output": { type: "string" },
      "comment-memory-dir": { type: "string" },
    },
  });
  const repositoryRoot = values["repository-root"];
  if (!repositoryRoot) {
    throw new Error("--repository-root is required.");
  }

  const workspaceRoot = values["workspace-root"];
  const commentMemoryDir = values["comment-memory-dir"];
  const apiBaseUrl = process.env.GITHUB_API_URL;
  const reviewPromptOutput =
    values["review-prompt-output"] ?? "/tmp/gh-aw/repository-review-prompt.md";
  const diffSummaryOutput =
    values["diff-summary-output"] ?? "/tmp/gh-aw/diff-summary.txt";
  const settings = await prepareReview(
    repositoryRoot,
    {
      model: process.env.AI_REVIEW_MODEL,
      reasoningEffort: process.env.AI_REVIEW_REASONING_EFFORT,
      reviewPromptPath: process.env.AI_REVIEW_PROMPT_PATH,
    },
    readReviewTarget(),
    process.env.GITHUB_TOKEN ?? "",
    {
      repository: process.env.GITHUB_REPOSITORY ?? "",
      ...(apiBaseUrl !== undefined ? { apiBaseUrl } : {}),
      ...(commentMemoryDir !== undefined ? { commentMemoryDir } : {}),
    },
    {
      builtinChecklistsDir:
        values["builtin-checklists-dir"] ?? DEFAULT_BUILTIN_CHECKLISTS_DIR,
      checklistsPath: process.env.AI_REVIEW_CHECKLISTS_PATH,
      disabledChecklists: process.env.AI_REVIEW_DISABLED_CHECKLISTS,
      stagingChecklistsDir:
        values["staging-checklists-dir"] ?? "/tmp/gh-aw/checklists",
      checklistsIndexPath:
        values["checklists-index"] ?? "/tmp/gh-aw/checklists-index.md",
      hookConfigPath: path.join(
        resolveHomeDir(),
        ".copilot",
        "hooks",
        "ai-review-guardrails.json",
      ),
      hookScriptPath: DEFAULT_HOOK_SCRIPT_PATH,
      ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
    },
  );
  await mkdir(path.dirname(reviewPromptOutput), { recursive: true });
  await writeFile(
    reviewPromptOutput,
    settings.reviewPrompt?.content ??
      "No additional repository review criteria.\n",
  );
  await mkdir(path.dirname(diffSummaryOutput), { recursive: true });
  await writeFile(diffSummaryOutput, settings.diffSummary, "utf8");
  console.log(
    `Verified exact review revisions and staged ${settings.checklists.activeChecklists.length} review checklist(s).`,
  );
} catch (error) {
  console.error(
    error instanceof Error ? error.message : "Failed to prepare review.",
  );
  process.exitCode = 1;
}
