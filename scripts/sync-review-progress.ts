import { CheckRunProgress } from "./lib/check-run-progress.ts";

const env = process.env;
try {
  await CheckRunProgress.fromEnvironment(env).sync({
    repository: env.AI_REVIEW_REPOSITORY ?? "",
    checkRunId: env.AI_REVIEW_CHECK_RUN_ID ?? "",
    token: env.AI_REVIEW_TOKEN ?? "",
    model: env.AI_REVIEW_MODEL || "not available",
    reasoningEffort: env.AI_REVIEW_REASONING_EFFORT || "not available",
    searchBackend: env.AI_REVIEW_SEARCH_BACKEND || "not available",
  });
} catch {
  console.warn(
    "::warning::Review progress synchronization could not start; verify its workflow job references, central run context, and scoped tokens.",
  );
  process.exitCode = 1;
}
