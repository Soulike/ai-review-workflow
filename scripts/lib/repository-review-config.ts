import { readFile } from "node:fs/promises";
import path from "node:path";
import { Octokit } from "@octokit/rest";
import { parseDocument } from "yaml";
import {
  requireReasoningEffort,
  type ReasoningEffort,
} from "./review-settings.ts";
import { selectSearchMcp, type SearchMcp } from "./search-mcp.ts";

export const REPOSITORY_REVIEW_CONFIG_PATH = ".github/ai-review.yml";

export type DispatchInput = {
  repo: string;
  prNumber: number;
  baseSha: string;
  headSha: string;
  token: string;
  apiBaseUrl?: string | undefined;
  forceFull?: boolean;
  deepseekApiKey?: string;
  tavilyApiKey?: string;
};

export type RepositoryReviewConfigInput = Pick<
  DispatchInput,
  "repo" | "baseSha" | "token" | "apiBaseUrl"
>;

export type DispatchErrorCode =
  | "invalid-input"
  | "invalid-defaults"
  | "invalid-config"
  | "github-api-error"
  | "missing-search-secret";

export type DispatchStaleReason = "closed" | "draft" | "head-mismatch";

export type DispatchResult = {
  state: "ready" | "stale" | "disabled" | "error";
  repo: string;
  pr_number: number | null;
  base_sha: string;
  head_sha: string;
  model: string;
  reasoning_effort: string;
  review_prompt_path: string;
  checklists_path: string;
  network_allowed: string;
  search_backend: SearchMcp | "";
  force_full: boolean;
  error: string;
  error_code: DispatchErrorCode | "";
  error_field: string;
  stale_reason: DispatchStaleReason | "";
  reason: string;
};

export type RepositoryReviewConfig = {
  enabled: boolean;
  model: string;
  reasoning_effort: ReasoningEffort;
  review_prompt_path: string;
  checklists_path: string;
  network_allowed: string;
};

export type RepositoryReviewConfigOverrides = Partial<RepositoryReviewConfig>;

const configFields = new Set([
  "enabled",
  "model",
  "reasoning_effort",
  "review_prompt_path",
  "checklists_path",
  "network_allowed",
]);
const defaultsUrl = new URL(
  "../../config/review-defaults.json",
  import.meta.url,
);
const shaPattern = /^[0-9a-f]{40}$/u;
const slugPartPattern = /^[A-Za-z0-9_.-]+$/u;
const silentLog = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

export class DispatchError extends Error {
  readonly code: DispatchErrorCode;
  readonly field: string;

  constructor(
    code: DispatchErrorCode,
    field: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "DispatchError";
    this.code = code;
    this.field = field;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidConfig(field: string, message: string): DispatchError {
  return new DispatchError(
    "invalid-config",
    field,
    `${field} in ${REPOSITORY_REVIEW_CONFIG_PATH}: ${message}`,
  );
}

function validateEffort(
  value: unknown,
  field: string,
  invalid: (message: string) => DispatchError,
): ReasoningEffort {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw invalid("must be a supported non-empty string.");
  }
  try {
    return requireReasoningEffort(value);
  } catch (cause) {
    if (!(cause instanceof Error)) throw cause;
    throw invalid(`${cause.message} Set ${field} to one of these values.`);
  }
}

async function loadDefaults(): Promise<
  Pick<RepositoryReviewConfig, "model" | "reasoning_effort">
> {
  let raw: string;
  try {
    raw = await readFile(defaultsUrl, "utf8");
  } catch (cause) {
    throw new DispatchError(
      "invalid-defaults",
      "defaults",
      "Could not read config/review-defaults.json in the upstream checkout.",
      { cause },
    );
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (cause) {
    throw new DispatchError(
      "invalid-defaults",
      "defaults",
      "config/review-defaults.json must contain a valid JSON object.",
      { cause },
    );
  }
  if (!isRecord(value)) {
    throw new DispatchError(
      "invalid-defaults",
      "defaults",
      "config/review-defaults.json must contain a JSON object.",
    );
  }
  const invalid = (field: string) => (message: string) =>
    new DispatchError(
      "invalid-defaults",
      field,
      `${field} in config/review-defaults.json: ${message}`,
    );
  if (typeof value.model !== "string" || value.model.trim().length === 0) {
    throw invalid("model")("must be a non-empty string.");
  }
  return {
    model: value.model.trim(),
    reasoning_effort: validateEffort(
      value.reasoning_effort,
      "reasoning_effort",
      invalid("reasoning_effort"),
    ),
  };
}

function validatePath(
  value: unknown,
  field: "review_prompt_path" | "checklists_path",
): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw invalidConfig(
      field,
      "must be a non-empty repository-relative path; use forward slashes.",
    );
  }
  const configured = value.trim();
  const normalized = path.posix.normalize(configured);
  if (
    path.posix.isAbsolute(configured) ||
    path.win32.isAbsolute(configured) ||
    /^[A-Za-z]:/u.test(configured) ||
    configured.includes("\\") ||
    normalized === ".." ||
    normalized.startsWith("../")
  ) {
    throw invalidConfig(
      field,
      "must stay within the repository root; use a relative path with forward slashes and no escape through '..'.",
    );
  }
  if (
    field === "review_prompt_path" &&
    ![".md", ".markdown"].includes(path.posix.extname(configured).toLowerCase())
  ) {
    throw invalidConfig(
      field,
      "must name a .md or .markdown file within the repository.",
    );
  }
  return configured;
}

function normalizeNetwork(value: unknown): string {
  const values = typeof value === "string" ? [value] : value;
  if (
    !Array.isArray(values) ||
    !values.every((entry: unknown) => typeof entry === "string")
  ) {
    throw invalidConfig(
      "network_allowed",
      "must be a comma-separated string or an array of strings.",
    );
  }
  return values
    .flatMap((entry: string) => entry.split(","))
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .join(",");
}

export function parseRepositoryReviewConfig(
  raw: string,
): RepositoryReviewConfigOverrides {
  const document = parseDocument(raw, { uniqueKeys: true });
  const yamlError = document.errors[0];
  if (yamlError !== undefined) {
    throw invalidConfig(
      "YAML",
      `malformed YAML: ${yamlError.message} Fix the YAML syntax at the indicated location.`,
    );
  }
  let value: unknown;
  try {
    value = document.toJS({ mapAsMap: true, maxAliasCount: 0 });
  } catch (cause) {
    if (!(cause instanceof Error)) throw cause;
    throw invalidConfig(
      "YAML",
      `malformed YAML: ${cause.message} Use literal values without YAML aliases.`,
    );
  }
  if (!(value instanceof Map)) {
    throw invalidConfig(
      "root",
      "must be a YAML mapping of optional fields; use field: value entries.",
    );
  }
  const fields = new Map<string, unknown>();
  for (const [key, entry] of value) {
    if (typeof key !== "string") {
      throw invalidConfig(
        "root",
        "field names must be strings; use the supported v1 field names.",
      );
    }
    if (!configFields.has(key)) {
      throw invalidConfig(
        key,
        "unknown field; remove it or use one of enabled, model, reasoning_effort, review_prompt_path, checklists_path, network_allowed.",
      );
    }
    fields.set(key, entry);
  }
  const overrides: RepositoryReviewConfigOverrides = {};
  if (fields.has("enabled")) {
    const enabled = fields.get("enabled");
    if (typeof enabled !== "boolean") {
      throw invalidConfig("enabled", "must be a boolean (true or false).");
    }
    overrides.enabled = enabled;
  }
  if (fields.has("model")) {
    const model = fields.get("model");
    if (typeof model !== "string" || model.trim().length === 0) {
      throw invalidConfig("model", "must be a non-empty string.");
    }
    overrides.model = model.trim();
  }
  if (fields.has("reasoning_effort")) {
    overrides.reasoning_effort = validateEffort(
      fields.get("reasoning_effort"),
      "reasoning_effort",
      (message) => invalidConfig("reasoning_effort", message),
    );
  }
  if (fields.has("review_prompt_path")) {
    overrides.review_prompt_path = validatePath(
      fields.get("review_prompt_path"),
      "review_prompt_path",
    );
  }
  if (fields.has("checklists_path")) {
    overrides.checklists_path = validatePath(
      fields.get("checklists_path"),
      "checklists_path",
    );
  }
  if (fields.has("network_allowed")) {
    overrides.network_allowed = normalizeNetwork(fields.get("network_allowed"));
  }
  return overrides;
}

function githubStatus(error: unknown): number | undefined {
  return isRecord(error) && typeof error.status === "number"
    ? error.status
    : undefined;
}

function githubError(operation: string, error: unknown): DispatchError {
  const status = githubStatus(error);
  const detail = error instanceof Error ? error.message : String(error);
  return new DispatchError(
    "github-api-error",
    "",
    `GitHub API failed while ${operation}${status === undefined ? "" : ` (HTTP ${status})`}: ${detail}`,
    { cause: error },
  );
}

function splitRepo(repo: string): { owner: string; repo: string } {
  const parts = repo.split("/");
  const [owner, name] = parts;
  if (
    parts.length !== 2 ||
    owner === undefined ||
    name === undefined ||
    !slugPartPattern.test(owner) ||
    !slugPartPattern.test(name) ||
    owner === "." ||
    owner === ".." ||
    name === "." ||
    name === ".."
  ) {
    throw new DispatchError(
      "invalid-input",
      "repo",
      "repo must be a GitHub owner/repository slug (for example, owner/repo).",
    );
  }
  return { owner, repo: name };
}

function apiUrl(value: string | undefined): string {
  if (value === undefined || value.trim().length === 0)
    return "https://api.github.com";
  let url: URL;
  try {
    url = new URL(value);
  } catch (cause) {
    throw new DispatchError(
      "invalid-input",
      "api_base_url",
      "api_base_url must be a valid HTTP(S) GitHub API URL.",
      { cause },
    );
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new DispatchError(
      "invalid-input",
      "api_base_url",
      "api_base_url must be an HTTP(S) URL without credentials, query, or fragment.",
    );
  }
  return url.href.replace(/\/+$/u, "");
}

function githubClient(token: string, apiBaseUrl: string | undefined): Octokit {
  if (token.trim().length === 0) {
    throw new DispatchError(
      "invalid-input",
      "token",
      "GITHUB_TOKEN is required to read the consumer pull request and base configuration.",
    );
  }
  return new Octokit({
    auth: token.trim(),
    baseUrl: apiUrl(apiBaseUrl),
    log: silentLog,
    request: { signal: AbortSignal.timeout(30_000) },
  });
}

function validateBaseSha(baseSha: string): void {
  if (!shaPattern.test(baseSha)) {
    throw new DispatchError(
      "invalid-input",
      "base_sha",
      "base_sha must be a lowercase 40-character Git SHA.",
    );
  }
}

function emptyResult(input: DispatchInput): DispatchResult {
  return {
    state: "error",
    repo: input.repo,
    pr_number:
      Number.isSafeInteger(input.prNumber) && input.prNumber > 0
        ? input.prNumber
        : null,
    base_sha: input.baseSha,
    head_sha: input.headSha,
    model: "",
    reasoning_effort: "",
    review_prompt_path: "",
    checklists_path: "",
    network_allowed: "",
    search_backend: "",
    force_full: input.forceFull ?? false,
    error: "",
    error_code: "",
    error_field: "",
    stale_reason: "",
    reason: "",
  };
}

export function dispatchInputError(
  input: DispatchInput,
  field: string,
  message: string,
): DispatchResult {
  return {
    ...emptyResult(input),
    error: message,
    error_code: "invalid-input",
    error_field: field,
  };
}

function configContent(data: unknown): string {
  if (typeof data === "string") return data;
  if (
    !isRecord(data) ||
    data.type === "symlink" ||
    data.type === "submodule" ||
    (data.type !== undefined && data.type !== "file") ||
    typeof data.content !== "string"
  ) {
    throw invalidConfig(
      "file",
      "must be a regular file containing a YAML mapping; replace a directory or symlink with a regular file.",
    );
  }
  if (data.encoding === "utf-8" || data.encoding === "utf8")
    return data.content;
  if (data.encoding !== undefined && data.encoding !== "base64") {
    throw invalidConfig(
      "file",
      `has unsupported encoding "${String(data.encoding)}"; store a UTF-8 YAML file.`,
    );
  }
  const encoded = data.content.replace(/\s/gu, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(encoded) || encoded.length % 4 !== 0) {
    throw invalidConfig(
      "file",
      "GitHub returned invalid base64 content; retry or replace the file with valid UTF-8 YAML.",
    );
  }
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.toString("base64") !== encoded) {
    throw invalidConfig(
      "file",
      "GitHub returned invalid base64 content; retry or replace the file with valid UTF-8 YAML.",
    );
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (cause) {
    throw new DispatchError(
      "invalid-config",
      "file",
      `file in ${REPOSITORY_REVIEW_CONFIG_PATH}: must be UTF-8 YAML.`,
      { cause },
    );
  }
}

async function readConfig(
  octokit: Octokit,
  repository: { owner: string; repo: string },
  baseSha: string,
): Promise<RepositoryReviewConfigOverrides> {
  let data: unknown;
  try {
    const response = await octokit.request({
      method: "GET",
      url: "/repos/{owner}/{repo}/contents/{+path}",
      owner: repository.owner,
      repo: repository.repo,
      path: REPOSITORY_REVIEW_CONFIG_PATH,
      ref: baseSha,
    });
    data = response.data;
  } catch (error) {
    if (githubStatus(error) === 404) return {};
    throw githubError(
      `loading ${REPOSITORY_REVIEW_CONFIG_PATH} at base ${baseSha}`,
      error,
    );
  }
  return parseRepositoryReviewConfig(configContent(data));
}

async function resolveConfig(
  octokit: Octokit,
  repository: { owner: string; repo: string },
  baseSha: string,
): Promise<RepositoryReviewConfig> {
  const defaults = await loadDefaults();
  const overrides = await readConfig(octokit, repository, baseSha);
  return {
    enabled: true,
    ...defaults,
    review_prompt_path: "",
    checklists_path: "",
    network_allowed: "",
    ...overrides,
  };
}

export async function loadRepositoryReviewConfig(
  input: RepositoryReviewConfigInput,
): Promise<RepositoryReviewConfig> {
  const repository = splitRepo(input.repo);
  validateBaseSha(input.baseSha);
  const octokit = githubClient(input.token, input.apiBaseUrl);
  return resolveConfig(octokit, repository, input.baseSha);
}

async function resolveDispatch(
  input: DispatchInput,
  result: DispatchResult,
): Promise<DispatchResult> {
  const repository = splitRepo(input.repo);
  if (!Number.isSafeInteger(input.prNumber) || input.prNumber < 1) {
    throw new DispatchError(
      "invalid-input",
      "pr_number",
      "pr_number must be a positive safe integer.",
    );
  }
  validateBaseSha(input.baseSha);
  if (!shaPattern.test(input.headSha)) {
    throw new DispatchError(
      "invalid-input",
      "head_sha",
      "head_sha must be a lowercase 40-character Git SHA.",
    );
  }
  const octokit = githubClient(input.token, input.apiBaseUrl);
  let pull: unknown;
  try {
    const response = await octokit.rest.pulls.get({
      ...repository,
      pull_number: input.prNumber,
    });
    pull = response.data;
  } catch (error) {
    throw githubError(
      `loading pull request ${input.repo}#${input.prNumber}`,
      error,
    );
  }
  if (
    !isRecord(pull) ||
    (pull.state !== "open" && pull.state !== "closed") ||
    (pull.state === "open" && typeof pull.draft !== "boolean")
  ) {
    throw new DispatchError(
      "github-api-error",
      "",
      `GitHub API did not return a valid pull request state and draft flag for ${input.repo}#${input.prNumber}.`,
    );
  }
  if (pull.state === "closed") {
    return {
      ...result,
      state: "stale",
      stale_reason: "closed",
      reason: "Pull request is closed.",
    };
  }
  if (pull.draft === true) {
    return {
      ...result,
      state: "stale",
      stale_reason: "draft",
      reason: "Pull request is a draft.",
    };
  }
  if (
    !isRecord(pull.head) ||
    typeof pull.head.sha !== "string" ||
    !shaPattern.test(pull.head.sha)
  ) {
    throw new DispatchError(
      "github-api-error",
      "",
      `GitHub API did not return a valid live head SHA for ${input.repo}#${input.prNumber}.`,
    );
  }
  if (pull.head.sha !== input.headSha) {
    return {
      ...result,
      state: "stale",
      stale_reason: "head-mismatch",
      reason: `Pull request head ${pull.head.sha} does not match dispatched head ${input.headSha}.`,
    };
  }
  const config = await resolveConfig(octokit, repository, input.baseSha);
  const resolved = {
    ...result,
    model: config.model,
    reasoning_effort: config.reasoning_effort,
    review_prompt_path: config.review_prompt_path,
    checklists_path: config.checklists_path,
    network_allowed: config.network_allowed,
  };
  if (!config.enabled) {
    return {
      ...resolved,
      state: "disabled",
      reason: `Repository review configuration at ${input.baseSha} has enabled: false.`,
    };
  }
  let searchBackend: SearchMcp;
  try {
    searchBackend = selectSearchMcp({
      deepseekApiKey: input.deepseekApiKey,
      tavilyApiKey: input.tavilyApiKey,
    });
  } catch (cause) {
    if (!(cause instanceof Error)) throw cause;
    throw new DispatchError(
      "missing-search-secret",
      "search_backend",
      cause.message,
      { cause },
    );
  }
  return { ...resolved, state: "ready", search_backend: searchBackend };
}

export async function prepareDispatch(
  input: DispatchInput,
): Promise<DispatchResult> {
  const result = emptyResult(input);
  try {
    return await resolveDispatch(input, result);
  } catch (error) {
    if (error instanceof DispatchError) {
      return {
        ...result,
        state: "error",
        error: error.message,
        error_code: error.code,
        error_field: error.field,
      };
    }
    return {
      ...result,
      state: "error",
      error_code: "github-api-error",
      error_field: "",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
