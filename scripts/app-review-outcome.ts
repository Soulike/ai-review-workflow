import { appendFile } from "node:fs/promises";
import { appReviewOutcome } from "./lib/app-review-outcome.ts";

const environment = process.env;
const outcome = await appReviewOutcome({
  state: environment.AI_REVIEW_STATE ?? "",
  dispatchResult: environment.AI_REVIEW_DISPATCH_RESULT ?? "",
  backend: environment.AI_REVIEW_BACKEND ?? "",
  deepseekResult: environment.AI_REVIEW_DEEPSEEK_RESULT ?? "",
  tavilyResult: environment.AI_REVIEW_TAVILY_RESULT ?? "",
  error: environment.AI_REVIEW_ERROR ?? "",
  errorCode: environment.AI_REVIEW_ERROR_CODE ?? "",
  errorField: environment.AI_REVIEW_ERROR_FIELD ?? "",
  staleReason: environment.AI_REVIEW_STALE_REASON ?? "",
  resultFile: environment.AI_REVIEW_RESULT_FILE ?? "",
  stageFailure: environment.AI_REVIEW_STAGE_FAILURE ?? "",
});
const output = [
  `state=${outcome.state}`,
  `verdict=${outcome.state === "ready" ? outcome.verdict : ""}`,
  `mode=${outcome.state === "ready" ? (outcome.mode ?? "") : ""}`,
  `error_code=${outcome.state === "error" ? (outcome.code ?? "") : ""}`,
  `error_field=${outcome.state === "error" ? (outcome.field ?? "") : ""}`,
  `stale_reason=${outcome.state === "stale" ? (outcome.reason ?? "") : ""}`,
];
if (outcome.state === "error" && outcome.message) {
  let delimiter = "APP_REVIEW_ERROR";
  while (outcome.message.split(/\r\n|\r|\n/u).includes(delimiter))
    delimiter += "_";
  output.push(`error<<${delimiter}`, outcome.message, delimiter);
} else {
  output.push("error=");
}
if (environment.GITHUB_OUTPUT) {
  await appendFile(environment.GITHUB_OUTPUT, `${output.join("\n")}\n`, "utf8");
}
console.log(JSON.stringify(outcome));
