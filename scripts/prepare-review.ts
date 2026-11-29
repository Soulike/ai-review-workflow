import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { readReviewTarget } from "./lib/review-target.ts";
import { prepareReview } from "./lib/prepare-review.ts";

const DEFAULT_BUILTIN_REVIEWERS_DIR = fileURLToPath(
  new URL("../reviewers", import.meta.url),
);
const DEFAULT_HOOK_SCRIPT_PATH = fileURLToPath(
  new URL("./specialist-guard-hook.ts", import.meta.url),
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
      "builtin-reviewers-dir": { type: "string" },
      "staging-agents-dir": { type: "string" },
      "active-reviewers-manifest": { type: "string" },
      "hook-config-path": { type: "string" },
      "hook-script-path": { type: "string" },
      "review-prompt-output": { type: "string" },
    },
  });
  const repositoryRoot = values["repository-root"];
  if (!repositoryRoot) {
    throw new Error("--repository-root is required.");
  }

  const workspaceRoot = values["workspace-root"];
  const reviewPromptOutput =
    values["review-prompt-output"] ?? "/tmp/gh-aw/repository-review-prompt.md";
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
      builtinReviewersDir:
        values["builtin-reviewers-dir"] ?? DEFAULT_BUILTIN_REVIEWERS_DIR,
      reviewersPath: process.env.AI_REVIEW_REVIEWERS_PATH,
      disabledReviewers: process.env.AI_REVIEW_DISABLED_REVIEWERS,
      stagingAgentsDir:
        values["staging-agents-dir"] ?? "/tmp/gh-aw/.github/agents",
      activeReviewersManifestPath:
        values["active-reviewers-manifest"] ??
        "/tmp/gh-aw/active-reviewers.json",
      hookConfigPath:
        values["hook-config-path"] ??
        path.join(
          resolveHomeDir(),
          ".copilot",
          "hooks",
          "ai-review-guardrails.json",
        ),
      hookScriptPath: values["hook-script-path"] ?? DEFAULT_HOOK_SCRIPT_PATH,
      ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
    },
  );
  await mkdir(path.dirname(reviewPromptOutput), { recursive: true });
  await writeFile(
    reviewPromptOutput,
    settings.reviewPrompt?.content ??
      "No additional repository review criteria.\n",
  );
  console.log(
    `Verified exact review revisions and staged ${settings.specialists.activeReviewers.length} specialist reviewer(s).`,
  );
} catch (error) {
  console.error(
    error instanceof Error ? error.message : "Failed to prepare review.",
  );
  process.exitCode = 1;
}
