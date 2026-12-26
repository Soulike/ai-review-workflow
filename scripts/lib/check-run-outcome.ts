import { parseArgs } from "node:util";
import { Octokit } from "@octokit/rest";
import type { FailedJob } from "./check-run-progress.ts";

export const CHECK_RUN_NAME = "AI Review";
export const DEFAULT_GITHUB_API_URL = "https://api.github.com";
const USER_AGENT = "Soulike-ai-review-workflow";
const MAX_FAILED_JOBS_SUMMARY_LENGTH = 2_000;
const MAX_FAILED_ENTRY_CODE_POINTS = 400;

export type CheckRunOutcome =
  | {
      state: "ready";
      verdict: "approved" | "needs-change";
      mode?: "full" | "incremental";
    }
  | { state: "stale"; reason?: string }
  | { state: "disabled" }
  | { state: "cancelled" }
  | {
      state: "error";
      code?: string;
      field?: string;
      message?: string;
      failedJobs?: readonly FailedJob[];
    };

export type CheckRunContext = {
  mode?: string;
  model?: string;
};

export type CheckRunUpdate = {
  status: "completed";
  conclusion: "success" | "failure" | "skipped" | "cancelled";
  details_url: string;
  output: { title: string; summary: string; text?: string };
};

export type CheckRunReporterOptions = {
  repository: string;
  checkRunId: string | number;
  token: string;
  detailsUrl: string;
  outcome: CheckRunOutcome;
  context?: CheckRunContext;
  apiBaseUrl?: string;
  jobTimings?: string;
};

const modelPattern = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/u;
const ownerPattern = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/u;
const repoPattern = /^[A-Za-z0-9_.-]{1,100}$/u;
const idPattern = /^[1-9][0-9]*$/u;

function required(value: string | undefined, label: string): string {
  if (value === undefined || value.trim() === "") {
    throw new Error(`${label} is required.`);
  }
  return value;
}

function validateRepository(value: string): string {
  if (typeof value !== "string") {
    throw new Error("Repository must be a GitHub owner/repo slug.");
  }
  const parts = value.split("/");
  const [owner, repo] = parts;
  if (
    parts.length !== 2 ||
    owner === undefined ||
    repo === undefined ||
    !ownerPattern.test(owner) ||
    !repoPattern.test(repo) ||
    repo === "." ||
    repo === ".." ||
    repo.endsWith(".git")
  ) {
    throw new Error("Repository must be a GitHub owner/repo slug.");
  }
  return value;
}

function validateId(value: string | number): string {
  if (
    (typeof value !== "number" && typeof value !== "string") ||
    (typeof value === "number" && !Number.isSafeInteger(value)) ||
    !idPattern.test(String(value)) ||
    !Number.isSafeInteger(Number(value))
  ) {
    throw new Error("Check Run ID must be a positive safe integer.");
  }
  return String(value);
}

function validateToken(value: string): string {
  if (
    typeof value !== "string" ||
    value === "" ||
    /[^A-Za-z0-9_.~-]/u.test(value)
  ) {
    throw new Error(
      "Installation token is required and must be a single non-empty credential.",
    );
  }
  return value;
}

function parseUrl(value: string, label: string): URL {
  if (
    typeof value !== "string" ||
    value.trim() !== value ||
    hasControlCharacters(value)
  ) {
    throw new Error(
      `${label} must be a valid URL without whitespace or control characters.`,
    );
  }
  try {
    return new URL(value);
  } catch {
    throw new Error(`${label} must be a valid URL.`);
  }
}

function hasControlCharacters(value: string): boolean {
  return Array.from(value).some((character) => {
    const code = character.charCodeAt(0);
    return code <= 0x20 || code === 0x7f;
  });
}

function validateApiUrl(value: string): string {
  const url = parseUrl(value, "GitHub API URL");
  const loopback =
    url.hostname === "127.0.0.1" ||
    url.hostname === "localhost" ||
    url.hostname === "[::1]";
  if (
    (url.protocol !== "https:" && (url.protocol !== "http:" || !loopback)) ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error(
      "GitHub API URL must be HTTPS (HTTP is allowed only on loopback), without credentials, query, or fragment.",
    );
  }
  return url.href.replace(/\/+$/u, "");
}

function validateDetailsUrl(value: string): string {
  const url = parseUrl(value, "Details URL");
  if (
    url.protocol !== "https:" ||
    url.hostname !== "github.com" ||
    url.port !== "" ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error(
      "Details URL must be a public https://github.com/OWNER/REPO/actions/runs/ID Actions run URL.",
    );
  }
  const parts = url.pathname.split("/");
  const [, owner, repo, actions, runs, id, attempts, attemptId] = parts;
  if (
    owner === undefined ||
    repo === undefined ||
    !ownerPattern.test(owner) ||
    !repoPattern.test(repo) ||
    actions !== "actions" ||
    runs !== "runs" ||
    id === undefined ||
    !idPattern.test(id) ||
    !Number.isSafeInteger(Number(id)) ||
    (attempts !== undefined &&
      (attempts !== "attempts" ||
        attemptId === undefined ||
        !idPattern.test(attemptId) ||
        parts.length !== 8)) ||
    (attempts === undefined && parts.length !== 6)
  ) {
    throw new Error(
      "Details URL must be a public https://github.com/OWNER/REPO/actions/runs/ID Actions run URL.",
    );
  }
  return url.href;
}

function validateMode(mode: string | undefined): string | undefined {
  if (mode === undefined) return undefined;
  if (mode !== "incremental" && mode !== "full") {
    throw new Error("Mode must be incremental or full.");
  }
  return mode;
}

function sanitizeModel(model: string | undefined): string | undefined {
  if (model === undefined) return undefined;
  return modelPattern.test(model) ? model : undefined;
}

function validateField(field: string | undefined): string | undefined {
  if (field === undefined || field.length > 100) return undefined;
  if (
    Array.from(field).some((character) => {
      const code = character.charCodeAt(0);
      return (code < 0x20 && !"\t\n\r".includes(character)) || code === 0x7f;
    })
  )
    return undefined;
  const normalized = field.trim().replace(/\s+/gu, " ");
  if (
    normalized === "" ||
    /https?:|gh[pousr]_|github_pat_|bearer\b/iu.test(normalized)
  )
    return undefined;
  return normalized;
}

function escapeDiagnostic(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("`", "&#96;")
    .replaceAll("[", "&#91;")
    .replaceAll("]", "&#93;")
    .replaceAll("\\", "&#92;");
}

function normalizeJobLabel(value: string): string {
  return Array.from(value, (character) => {
    const code = character.charCodeAt(0);
    return code <= 0x20 || code === 0x7f ? " " : character;
  })
    .join("")
    .replace(/ +/gu, " ")
    .trim();
}

function formatFailedJobs(
  failedJobs: readonly FailedJob[] | undefined,
): string | undefined {
  if (failedJobs === undefined || failedJobs.length === 0) return undefined;
  const entries: string[] = [];
  for (const item of failedJobs) {
    const job = normalizeJobLabel(item.job);
    if (job === "") continue;
    const steps = item.steps
      .map((step) => normalizeJobLabel(step))
      .filter((step) => step !== "");
    const rawEntry = steps.length > 0 ? `${job} (${steps.join(", ")})` : job;
    const codePoints = Array.from(rawEntry);
    const bounded =
      codePoints.length > MAX_FAILED_ENTRY_CODE_POINTS
        ? `${codePoints.slice(0, MAX_FAILED_ENTRY_CODE_POINTS - 3).join("")}...`
        : rawEntry;
    entries.push(escapeDiagnostic(bounded));
  }
  if (entries.length === 0) return undefined;
  const suffix = "; ... (see job table below)";
  const kept: string[] = [];
  let length = 0;
  for (const entry of entries) {
    const separator = kept.length === 0 ? 0 : 2;
    if (length + separator + entry.length <= MAX_FAILED_JOBS_SUMMARY_LENGTH) {
      kept.push(entry);
      length += separator + entry.length;
      continue;
    }
    return kept.length === 0
      ? `${entry}${suffix}`
      : `${kept.join("; ")}${suffix}`;
  }
  return kept.join("; ");
}

function configDiagnostic(
  message: string | undefined,
  field: string | undefined,
): string | undefined {
  if (message === undefined) return undefined;
  const text = message.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  let checked = text;
  if (field !== undefined && validateField(field) !== undefined) {
    checked = checked
      .replaceAll(`"${field}"`, '""')
      .replaceAll(`'${field}'`, "''");
  }
  if (
    text.length > 500 ||
    hasControlCharactersExceptNewline(text) ||
    /https?:|gh[pousr]_|github_pat_|bearer\b|\b(?:token|secret|password|credential)\b/iu.test(
      checked,
    )
  ) {
    return undefined;
  }
  const safe = escapeDiagnostic(
    text
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .join(" "),
  );
  return safe || undefined;
}

function hasControlCharactersExceptNewline(value: string): boolean {
  return Array.from(value).some((character) => {
    const code = character.charCodeAt(0);
    return (code < 0x20 && code !== 0x0a) || code === 0x7f;
  });
}

function failure(
  code: string | undefined,
):
  | "config"
  | "engine"
  | "dispatch"
  | "search"
  | "github"
  | "input"
  | "cancelled"
  | "unknown" {
  switch (code) {
    case "invalid-config":
    case "invalid_config":
    case "invalid-configuration":
    case "config-validation":
    case "config-error":
    case "config":
      return "config";
    case "engine":
    case "engine-failed":
    case "engine-failure":
    case "engine-error":
    case "engine failed":
      return "engine";
    case "dispatch":
    case "dispatch-failed":
    case "dispatch-failure":
    case "workflow-dispatch":
    case "workflow-dispatch-failed":
    case "dispatch failed":
      return "dispatch";
    case "missing-search-secret":
    case "search-mcp":
    case "search-mcp-selection":
    case "search-backend":
      return "search";
    case "github-api-error":
    case "github-api":
    case "api-error":
      return "github";
    case "invalid-input":
    case "invalid-inputs":
      return "input";
    case "cancelled":
    case "canceled":
      return "cancelled";
    default:
      return "unknown";
  }
}

function isDraft(reason: string | undefined): boolean {
  return (
    reason === "draft" ||
    reason === "converted-to-draft" ||
    reason === "converted_to_draft" ||
    reason === "pr-draft"
  );
}

function result(
  conclusion: CheckRunUpdate["conclusion"],
  title: string,
  context: CheckRunContext,
  body: string,
  nextAction: string,
  detailsUrl: string,
): CheckRunUpdate {
  return {
    status: "completed",
    conclusion,
    details_url: detailsUrl,
    output: {
      title: `${CHECK_RUN_NAME}: ${title}`,
      summary: [
        `[Open central Actions run](${detailsUrl})`,
        "",
        `Mode: ${context.mode ?? "not available"}`,
        `Model: ${context.model ?? "not available"}`,
        body,
        `Next action: ${nextAction}`,
      ].join("\n"),
    },
  };
}

function validateOutcome(outcome: CheckRunOutcome): void {
  if (outcome === null || typeof outcome !== "object") {
    throw new Error("A review outcome is required.");
  }
  if (outcome.state === "error") {
    if (
      outcome.code === undefined &&
      outcome.field === undefined &&
      (outcome.message === undefined || outcome.message.trim() === "")
    ) {
      throw new Error(
        "An error state requires a failure code, configuration field, or reason.",
      );
    }
    return;
  }
  if (
    outcome.state === "ready" &&
    outcome.verdict !== "approved" &&
    outcome.verdict !== "needs-change"
  ) {
    throw new Error(
      "A ready state requires a verdict of approved or needs-change.",
    );
  }
}

/** Maps a dispatch state and trusted stage signals to an honest consumer review gate. */
export function checkRunOutcome(
  outcome: CheckRunOutcome,
  context: CheckRunContext,
  detailsUrl: string,
): CheckRunUpdate {
  const url = validateDetailsUrl(detailsUrl);
  const mode = validateMode(context.mode);
  const model = sanitizeModel(context.model);
  const safeContext = {
    ...(mode === undefined ? {} : { mode }),
    ...(model === undefined ? {} : { model }),
  };
  validateOutcome(outcome);
  switch (outcome.state) {
    case "ready":
      if (outcome.verdict === "approved") {
        return result(
          "success",
          "approved",
          safeContext,
          "Verdict: approved",
          "Merge once human approval and candidate CI pass.",
          url,
        );
      }
      if (outcome.verdict === "needs-change") {
        return result(
          "failure",
          "changes required",
          safeContext,
          "Verdict: needs-change; open blocking findings require changes.",
          "Push fixes for an incremental review, or click Re-run / comment /review after discussion or check updates.",
          url,
        );
      }
      throw new Error(
        "A ready state requires a verdict of approved or needs-change.",
      );
    case "disabled":
      return result(
        "skipped",
        "disabled on base",
        safeContext,
        "Review disabled: enabled is false in the repository review configuration on base; no inference or PR comment was published.",
        "Re-enable review on the default branch (base) when ready; required ruleset check behavior depends on repository settings.",
        url,
      );
    case "stale":
      if (isDraft(outcome.reason)) {
        return result(
          "cancelled",
          "draft pull request",
          safeContext,
          "Review cancelled: the pull request is a draft; no inference runs for this draft.",
          "Mark the pull request ready for review to trigger automatically.",
          url,
        );
      }
      if (
        outcome.reason === "closed" ||
        outcome.reason === "merged" ||
        outcome.reason === "pr-closed"
      ) {
        return result(
          "skipped",
          "pull request closed",
          safeContext,
          "Review skipped: the pull request is closed or merged; no review was published for this head.",
          "No retry is needed on a closed pull request; reopen it if review is still needed.",
          url,
        );
      }
      return result(
        "skipped",
        "stale head",
        safeContext,
        "Review skipped: this head is stale or superseded; no review was published for this head.",
        "Wait for the latest commit's AI Review Check Run.",
        url,
      );
    case "cancelled":
      return result(
        "cancelled",
        "cancelled",
        safeContext,
        "Review cancelled: execution did not complete; no completed verdict is available.",
        "If the pull request is still active, click Re-run or comment /review; for a draft, mark it ready for review first.",
        url,
      );
    case "error": {
      const field = validateField(outcome.field);
      const kind = failure(outcome.code);
      if (
        kind === "config" ||
        (kind === "unknown" && outcome.field !== undefined)
      ) {
        const diagnostic = configDiagnostic(outcome.message, outcome.field);
        const reason =
          diagnostic === undefined ? "validation failed." : diagnostic;
        return result(
          "failure",
          "invalid repository review configuration",
          safeContext,
          `Failure: repository review configuration validation failed. Invalid field: ${field === undefined ? "configuration" : escapeDiagnostic(field)}; ${reason}`,
          "Fix the repository review configuration on the default branch (base), then click Re-run or push a commit.",
          url,
        );
      }
      switch (kind) {
        case "cancelled":
          return checkRunOutcome({ state: "cancelled" }, safeContext, url);
        case "engine": {
          const failedSummary = formatFailedJobs(outcome.failedJobs);
          const body = [
            "Failure: the review engine did not complete; a verdict and publication cannot be confirmed.",
            ...(failedSummary === undefined
              ? []
              : [`Failed: ${failedSummary}`]),
          ].join("\n");
          return result(
            "failure",
            "engine failed",
            safeContext,
            body,
            "Inspect the linked public Actions log, resolve the engine failure, then click Re-run or comment /review.",
            url,
          );
        }
        case "dispatch":
          return result(
            "failure",
            "dispatch failed",
            safeContext,
            "Failure: workflow dispatch failed; no workflow run started and no prior review was published by this attempt.",
            "Click Re-run on the Check Run or comment /review to retry safely.",
            url,
          );
        case "search":
          return result(
            "failure",
            "search backend unavailable",
            safeContext,
            "Failure: no search MCP backend was available; inference did not run.",
            "Ask a maintainer to configure DeepSeek Web or Tavily in the central repository, then click Re-run or comment /review.",
            url,
          );
        case "github":
          return result(
            "failure",
            "GitHub API failed",
            safeContext,
            "Failure: GitHub API access failed; review completion and publication cannot be confirmed.",
            "Inspect the linked public Actions log and verify repository access and App permissions before clicking Re-run or commenting /review.",
            url,
          );
        case "input":
          return result(
            "failure",
            "invalid dispatch input",
            safeContext,
            "Failure: required dispatch inputs were invalid; inference did not run.",
            "Ask a maintainer to inspect the linked Actions log and correct dispatch inputs before retrying.",
            url,
          );
        case "unknown":
          return result(
            "failure",
            "review failed",
            safeContext,
            "Failure: a required stage failed or its outcome is unavailable; review completion and publication cannot be confirmed.",
            "Inspect the linked public Actions log, resolve the reported failure, then click Re-run or comment /review.",
            url,
          );
      }
      const exhaustive: never = kind;
      throw new Error(`Unsupported failure: ${String(exhaustive)}`);
    }
  }
  throw new Error("Unsupported review outcome.");
}

/** Updates only the existing Check Run ID; never creates or lists check runs. */
export async function reportCheckRun(
  options: CheckRunReporterOptions,
): Promise<CheckRunUpdate> {
  const repository = validateRepository(options.repository);
  const id = validateId(options.checkRunId);
  const token = validateToken(options.token);
  const apiUrl = validateApiUrl(options.apiBaseUrl ?? DEFAULT_GITHUB_API_URL);
  const update = checkRunOutcome(
    options.outcome,
    options.context ?? {},
    options.detailsUrl,
  );
  if (options.jobTimings !== undefined) {
    update.output.text = options.jobTimings;
  }
  const [owner, repo] = repository.split("/");
  if (owner === undefined || repo === undefined) {
    throw new Error("Repository must be a GitHub owner/repo slug.");
  }
  const octokit = new Octokit({
    auth: token,
    baseUrl: apiUrl,
    userAgent: USER_AGENT,
    request: {
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    },
    log: {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
    },
  });
  let failed = false;
  let status: number | undefined;
  try {
    await octokit.rest.checks.update({
      owner,
      repo,
      check_run_id: Number(id),
      status: update.status,
      conclusion: update.conclusion,
      details_url: update.details_url,
      output: update.output,
    });
  } catch (error: unknown) {
    failed = true;
    status =
      typeof error === "object" &&
      error !== null &&
      "status" in error &&
      typeof error.status === "number" &&
      "response" in error &&
      error.response !== undefined
        ? error.status
        : undefined;
  }
  if (failed) {
    if (status === undefined) {
      throw new Error(
        `Unable to complete the GitHub API update for Check Run ${id}; check connectivity and inspect the Check Run before retrying.`,
      );
    }
    const hints: Record<number, string> = {
      401: "verify the installation token",
      403: "verify the installation token has checks: write and repository access",
      404: "verify the repository and existing Check Run ID",
      422: "verify the existing Check Run and update fields",
      429: "wait for GitHub API rate limits to reset before retrying",
    };
    throw new Error(
      `GitHub API rejected Check Run ${id} (HTTP ${status}); ${hints[status] ?? "inspect GitHub API availability and retry"}.`,
    );
  }
  return update;
}

export function parseCheckRunCli(
  args: string[],
  env: NodeJS.ProcessEnv,
): CheckRunReporterOptions | "help" {
  const parsed = parseArgs({
    args,
    options: {
      help: { type: "boolean", short: "h" },
      repo: { type: "string" },
      repository: { type: "string" },
      "check-run-id": { type: "string" },
      "check-id": { type: "string" },
      state: { type: "string" },
      outcome: { type: "string" },
      verdict: { type: "string" },
      error: { type: "string" },
      "failure-reason": { type: "string" },
      "error-code": { type: "string" },
      "error-field": { type: "string" },
      reason: { type: "string" },
      "stale-reason": { type: "string" },
      mode: { type: "string" },
      "force-full": { type: "string" },
      model: { type: "string" },
      "details-url": { type: "string" },
      "api-url": { type: "string" },
      token: { type: "string" },
    },
    strict: true,
    allowPositionals: false,
  });
  if (parsed.values.help) return "help";
  const value = (flag: string | undefined, name: string): string | undefined =>
    flag ?? (env[name] === "" ? undefined : env[name]);
  const repository = required(
    parsed.values.repo ??
      parsed.values.repository ??
      value(undefined, "AI_REVIEW_REPOSITORY") ??
      value(undefined, "AI_REVIEW_REPO"),
    "Repository (--repo)",
  );
  const checkRunId = required(
    parsed.values["check-run-id"] ??
      parsed.values["check-id"] ??
      value(undefined, "AI_REVIEW_CHECK_RUN_ID"),
    "Check Run ID (--check-run-id)",
  );
  const token = required(
    parsed.values.token ??
      (env.AI_REVIEW_TOKEN !== undefined
        ? env.AI_REVIEW_TOKEN
        : (value(undefined, "AI_REVIEW_INSTALLATION_TOKEN") ??
          value(undefined, "GITHUB_TOKEN") ??
          value(undefined, "GH_TOKEN"))),
    "Installation token (AI_REVIEW_TOKEN)",
  );
  const explicitDetails =
    parsed.values["details-url"] ??
    value(undefined, "AI_REVIEW_DETAILS_URL") ??
    value(undefined, "GITHUB_RUN_URL");
  const server = value(undefined, "GITHUB_SERVER_URL");
  const runRepo = value(undefined, "GITHUB_REPOSITORY");
  const runId = value(undefined, "GITHUB_RUN_ID");
  const detailsUrl = required(
    explicitDetails ??
      (server !== undefined && runRepo !== undefined && runId !== undefined
        ? `${server}/${runRepo}/actions/runs/${runId}`
        : undefined),
    "Details URL (--details-url)",
  );
  const verdict =
    parsed.values.verdict ?? value(undefined, "AI_REVIEW_VERDICT");
  const error =
    parsed.values.error ??
    parsed.values["failure-reason"] ??
    value(undefined, "AI_REVIEW_ERROR") ??
    value(undefined, "AI_REVIEW_FAILURE_REASON");
  const code =
    parsed.values["error-code"] ?? value(undefined, "AI_REVIEW_ERROR_CODE");
  const field =
    parsed.values["error-field"] ?? value(undefined, "AI_REVIEW_ERROR_FIELD");
  const reason =
    parsed.values.reason ??
    parsed.values["stale-reason"] ??
    value(undefined, "AI_REVIEW_STALE_REASON") ??
    value(undefined, "AI_REVIEW_REASON");
  const state =
    parsed.values.state ??
    parsed.values.outcome ??
    value(undefined, "AI_REVIEW_STATE") ??
    (verdict !== undefined
      ? "ready"
      : error !== undefined || code !== undefined
        ? "error"
        : undefined);
  const forced =
    parsed.values["force-full"] ?? value(undefined, "AI_REVIEW_FORCE_FULL");
  if (forced !== undefined && forced !== "true" && forced !== "false") {
    throw new Error("Force full must be true or false.");
  }
  const mode =
    parsed.values.mode ??
    value(undefined, "AI_REVIEW_MODE") ??
    (forced === "true" ? "full" : undefined);
  if (mode !== undefined && forced === "true" && mode !== "full") {
    throw new Error("Mode and force-full disagree.");
  }
  const model = parsed.values.model ?? value(undefined, "AI_REVIEW_MODEL");
  const apiBaseUrl =
    parsed.values["api-url"] ??
    value(undefined, "GITHUB_API_URL") ??
    value(undefined, "AI_REVIEW_API_URL");
  const context: CheckRunContext = {};
  if (mode !== undefined) context.mode = mode;
  if (model !== undefined) context.model = model;
  const options = { repository, checkRunId, token, detailsUrl, context };
  switch (state) {
    case "ready":
      if (error !== undefined || code !== undefined || field !== undefined) {
        throw new Error(
          "A ready state cannot also carry a failure reason or field.",
        );
      }
      if (verdict !== "approved" && verdict !== "needs-change") {
        throw new Error(
          "A ready state requires --verdict approved or needs-change.",
        );
      }
      return {
        ...options,
        outcome: { state, verdict },
        ...(apiBaseUrl === undefined ? {} : { apiBaseUrl }),
      };
    case "stale":
      return {
        ...options,
        outcome: { state, ...(reason === undefined ? {} : { reason }) },
        ...(apiBaseUrl === undefined ? {} : { apiBaseUrl }),
      };
    case "disabled":
    case "cancelled":
    case "canceled":
      return {
        ...options,
        outcome: { state: state === "canceled" ? "cancelled" : state },
        ...(apiBaseUrl === undefined ? {} : { apiBaseUrl }),
      };
    case "error": {
      if (error === undefined && code === undefined && field === undefined) {
        throw new Error(
          "An error state requires --error-code, --error, or --error-field.",
        );
      }
      return {
        ...options,
        outcome: {
          state,
          ...(code === undefined
            ? error !== undefined && failure(error) !== "unknown"
              ? { code: error }
              : {}
            : { code }),
          ...(field === undefined ? {} : { field }),
          ...(error === undefined ? {} : { message: error }),
        },
        ...(apiBaseUrl === undefined ? {} : { apiBaseUrl }),
      };
    }
    default:
      throw new Error(
        "State must be ready, stale, disabled, error, or cancelled.",
      );
  }
}
