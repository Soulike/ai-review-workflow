import { open, realpath } from "node:fs/promises";
import path from "node:path";

export type ReviewSettingsInput = {
  model: string | undefined;
  reasoningEffort: string | undefined;
  reviewPromptPath: string | undefined;
};

const reasoningEfforts = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export type ReasoningEffort = (typeof reasoningEfforts)[number];

export function requireReasoningEffort(
  value: string | undefined,
): ReasoningEffort {
  const effort = reasoningEfforts.find((candidate) => candidate === value);
  if (effort === undefined) {
    throw new Error(
      `reasoning-effort is required and must be supported: ${reasoningEfforts.join(", ")}.`,
    );
  }
  return effort;
}

export function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

export async function resolveContainedRelativePath(
  rootPath: string,
  relativePath: string,
): Promise<{ readonly root: string; readonly resolvedPath: string }> {
  if (path.isAbsolute(relativePath) || path.win32.isAbsolute(relativePath)) {
    throw new Error("Path must be relative to the trusted root.");
  }
  const root = await realpath(rootPath);
  const candidate = path.resolve(root, relativePath);
  if (!isWithin(root, candidate)) {
    throw new Error("Path resolves outside the trusted root.");
  }
  const resolvedPath = await realpath(candidate);
  if (!isWithin(root, resolvedPath)) {
    throw new Error("Path resolves outside the trusted root.");
  }
  return { root, resolvedPath };
}

async function readPrompt(repositoryRoot: string, reviewPromptPath: string) {
  const invalidPath =
    "review-prompt-path must name a readable Markdown file within the repository.";
  if (
    ![".md", ".markdown"].includes(path.extname(reviewPromptPath).toLowerCase())
  ) {
    throw new Error(invalidPath);
  }
  try {
    const { resolvedPath } = await resolveContainedRelativePath(
      repositoryRoot,
      reviewPromptPath,
    );
    const handle = await open(resolvedPath, "r");
    try {
      if (!(await handle.stat()).isFile()) throw new Error(invalidPath);
      return {
        path: reviewPromptPath,
        content: await handle.readFile({ encoding: "utf8" }),
      };
    } finally {
      await handle.close();
    }
  } catch (cause) {
    throw new Error(invalidPath, { cause });
  }
}

export type ReviewSettings = {
  model: string;
  reasoningEffort: ReasoningEffort;
  reviewPrompt: { path: string; content: string } | null;
};

export async function loadReviewSettings(
  inputs: ReviewSettingsInput,
  repositoryRoot: string,
): Promise<ReviewSettings> {
  const reasoningEffort = requireReasoningEffort(inputs.reasoningEffort);
  const reviewPromptPath = inputs.reviewPromptPath?.trim();
  return {
    model: inputs.model?.trim() || "auto",
    reasoningEffort,
    reviewPrompt: reviewPromptPath
      ? await readPrompt(repositoryRoot, reviewPromptPath)
      : null,
  };
}
