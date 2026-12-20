import { readFile } from "node:fs/promises";
import type { CheckRunOutcome } from "./check-run-outcome.ts";
import { readReviewResult } from "./review-result.ts";

export type AppReviewOutcomeInput = {
  state: string;
  dispatchResult: string;
  backend: string;
  deepseekResult: string;
  tavilyResult: string;
  error: string;
  errorCode: string;
  errorField: string;
  staleReason: string;
  resultFile: string;
  stageFailure?: string;
};

function failure(code = "engine"): CheckRunOutcome {
  return { state: "error", code };
}

export async function appReviewOutcome(
  input: AppReviewOutcomeInput,
): Promise<CheckRunOutcome> {
  if (input.state === "stale") {
    return { state: "stale", reason: input.staleReason };
  }
  if (input.state === "disabled") return { state: "disabled" };
  if (input.state === "error") {
    return {
      state: "error",
      code:
        input.errorCode === "invalid-defaults"
          ? "dispatch"
          : input.errorCode || "dispatch",
      field: input.errorField,
      message: input.error,
    };
  }
  if (input.state !== "ready" || input.dispatchResult !== "success") {
    return failure("dispatch");
  }
  const engineResult =
    input.backend === "deepseek-web"
      ? input.deepseekResult
      : input.backend === "tavily"
        ? input.tavilyResult
        : "";
  if (engineResult === "cancelled") return { state: "cancelled" };
  if (engineResult !== "success") {
    return failure(
      input.stageFailure === "threat-detection" ||
        input.stageFailure === "comment-memory" ||
        input.stageFailure === "publication"
        ? input.stageFailure
        : "engine",
    );
  }
  try {
    const result = readReviewResult(
      JSON.parse(await readFile(input.resultFile, "utf8")),
    );
    return {
      state: "ready",
      verdict: result.verdict,
      ...(result.mode === undefined ? {} : { mode: result.mode }),
    };
  } catch {
    return failure();
  }
}
