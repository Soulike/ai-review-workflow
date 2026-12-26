import { lstat, readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { Octokit } from "@octokit/rest";
import { VFile } from "vfile";
import { matter } from "vfile-matter";

export const DEFAULT_GITHUB_API_URL = "https://api.github.com";
export const DEFAULT_COMMENT_MEMORY_DIR = "/tmp/gh-aw/comment-memory";
export const AI_REVIEW_MEMORY_FILE = "ai-review-state.md";
export const DEFAULT_TRUSTED_BOT_LOGIN = "github-actions[bot]";

const TRUSTED_AUTHOR_TYPE = "Bot";
const PROVENANCE_MARKER = "<!-- gh-aw-agentic-workflow:";
const FENCED_MEMORY_MARKER = "gh-aw-comment-memory:";
const LEGACY_MEMORY_MARKER = "<gh-aw-comment-memory";
const REQUEST_TIMEOUT_MS = 30_000;
const FULL_SHA_PATTERN = /^[0-9a-f]{40}$/u;

export type VerifiedPriorBaseline =
  | { readonly status: "missing" }
  | { readonly status: "invalid" }
  | {
      readonly status: "valid";
      readonly mergeBaseSha: string;
      readonly reviewedHeadSha: string;
    };

export type CommentMemoryVerificationOptions = {
  readonly repository: string;
  readonly prNumber: number;
  readonly token: string;
  readonly apiBaseUrl?: string;
  readonly commentMemoryDir?: string;
  readonly trustedBotLogin?: string;
};

export type CommentMemoryVerificationResult = {
  readonly scannedComments: number;
  readonly removedUnrelatedFiles: readonly string[];
  readonly priorBaseline: VerifiedPriorBaseline;
};

function validateBaselineShas(
  mergeBaseSha: unknown,
  reviewedHeadSha: unknown,
): VerifiedPriorBaseline {
  return typeof mergeBaseSha === "string" &&
    FULL_SHA_PATTERN.test(mergeBaseSha) &&
    typeof reviewedHeadSha === "string" &&
    FULL_SHA_PATTERN.test(reviewedHeadSha)
    ? { status: "valid", mergeBaseSha, reviewedHeadSha }
    : { status: "invalid" };
}

export function encodeVerifiedPriorBaseline(
  baseline: VerifiedPriorBaseline,
): string {
  return JSON.stringify(baseline);
}

export function decodeVerifiedPriorBaseline(
  output: string,
): VerifiedPriorBaseline {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    return { status: "invalid" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { status: "invalid" };
  }
  const fields = new Map(Object.entries(parsed));
  const status = fields.get("status");
  if (status === "missing" && fields.size === 1) {
    return { status: "missing" };
  }
  if (status === "invalid" && fields.size === 1) {
    return { status: "invalid" };
  }
  if (status === "valid" && fields.size === 3) {
    return validateBaselineShas(
      fields.get("mergeBaseSha"),
      fields.get("reviewedHeadSha"),
    );
  }
  return { status: "invalid" };
}

function readPriorBaseline(stateContent: string): VerifiedPriorBaseline {
  const cleaned = stateContent.startsWith("\uFEFF")
    ? stateContent.slice(1)
    : stateContent;
  const file = new VFile(cleaned);
  try {
    // Failsafe schema keeps unquoted digit-only or scientific-notation SHAs as exact strings.
    matter(file, {
      strip: true,
      yaml: {
        uniqueKeys: true,
        mapAsMap: true,
        maxAliasCount: 0,
        schema: "failsafe",
      },
    });
  } catch {
    return { status: "invalid" };
  }
  const rawMatter: unknown = file.data.matter;
  if (!(rawMatter instanceof Map) || rawMatter.size === 0) {
    return { status: "invalid" };
  }
  for (const key of rawMatter.keys()) {
    if (typeof key !== "string") {
      return { status: "invalid" };
    }
  }
  return validateBaselineShas(
    rawMatter.get("merge_base_sha"),
    rawMatter.get("reviewed_head_sha"),
  );
}

function isEnoent(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function normalizeLineEndings(value: string): string {
  return value.replaceAll("\r\n", "\n");
}

function resolveTrustedBotLogin(login: string | undefined): string {
  if (login === undefined) {
    return DEFAULT_TRUSTED_BOT_LOGIN;
  }
  if (
    login.length <= "[bot]".length ||
    !login.endsWith("[bot]") ||
    login.trim() !== login
  ) {
    throw new Error(
      `Invalid trusted bot login "${login}": expected a GitHub bot login such as "<app-slug>[bot]".`,
    );
  }
  return login;
}

function hasInvalidSlugChars(segment: string): boolean {
  for (const ch of segment) {
    if (ch <= " " || ch === "\\" || ch === "?" || ch === "#" || ch === "%") {
      return true;
    }
  }
  return false;
}

function parseRepositorySlug(repository: string): {
  readonly owner: string;
  readonly repo: string;
} {
  const trimmed = repository.trim();
  const parts = trimmed.split("/");
  const [owner, repo] = parts;
  if (
    parts.length !== 2 ||
    owner === undefined ||
    repo === undefined ||
    owner.length === 0 ||
    repo.length === 0 ||
    owner === "." ||
    owner === ".." ||
    repo === "." ||
    repo === ".." ||
    hasInvalidSlugChars(owner) ||
    hasInvalidSlugChars(repo)
  ) {
    throw new Error(
      `Invalid GITHUB_REPOSITORY "${repository}": expected non-empty "owner/repo".`,
    );
  }
  return { owner, repo };
}

function normalizeApiBaseUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (cause) {
    throw new Error(
      `Invalid GITHUB_API_URL "${rawUrl}": must be a valid http(s) URL.`,
      { cause },
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Invalid GITHUB_API_URL "${rawUrl}": protocol must be http: or https:.`,
    );
  }
  if (parsed.search.length > 0 || parsed.hash.length > 0) {
    throw new Error(
      `Invalid GITHUB_API_URL "${rawUrl}": query string and fragment are not allowed.`,
    );
  }
  let normalized = parsed.href;
  while (normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

const SILENT_OCTOKIT_LOG = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

function hasMemoryMarker(body: string): boolean {
  return (
    body.includes(FENCED_MEMORY_MARKER) || body.includes(LEGACY_MEMORY_MARKER)
  );
}

async function removeUnrelatedMemoryFiles(
  commentMemoryDir: string,
): Promise<readonly string[]> {
  const entries = (await readdir(commentMemoryDir)).sort((a, b) =>
    a.localeCompare(b),
  );
  const removed: string[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".md") || entry === AI_REVIEW_MEMORY_FILE) {
      continue;
    }
    await rm(path.join(commentMemoryDir, entry), {
      recursive: true,
      force: true,
    });
    removed.push(entry);
  }
  return removed;
}

async function verifyMaterializedStateFile(
  commentMemoryDir: string,
  prNumber: number,
  trustedBotLogin: string,
  trustedBotBodies: readonly string[],
): Promise<VerifiedPriorBaseline | null> {
  let dirStats;
  try {
    dirStats = await lstat(commentMemoryDir);
  } catch (error) {
    if (isEnoent(error)) {
      return null;
    }
    throw error;
  }
  if (!dirStats.isDirectory()) {
    throw new Error(
      `Comment-memory path "${commentMemoryDir}" must be a real directory.`,
    );
  }

  const stateFilePath = path.join(commentMemoryDir, AI_REVIEW_MEMORY_FILE);
  let stateStats;
  try {
    stateStats = await lstat(stateFilePath);
  } catch (error) {
    if (isEnoent(error)) {
      return { status: "missing" };
    }
    throw error;
  }
  if (!stateStats.isFile()) {
    throw new Error(
      `Materialized comment-memory file "${stateFilePath}" must be a regular file.`,
    );
  }

  const trimmedContent = normalizeLineEndings(
    await readFile(stateFilePath, "utf8"),
  ).trim();
  if (trustedBotBodies.length === 0) {
    throw new Error(
      `Materialized comment-memory file "${stateFilePath}" has no trusted ${trustedBotLogin} gh-aw comment on PR #${prNumber}.`,
    );
  }
  if (
    trimmedContent.length > 0 &&
    !trustedBotBodies.some((body) => body.includes(trimmedContent))
  ) {
    throw new Error(
      `Materialized comment-memory file "${stateFilePath}" does not match any trusted ${trustedBotLogin} gh-aw comment on PR #${prNumber}.`,
    );
  }
  return readPriorBaseline(trimmedContent);
}

export async function verifyAndCleanCommentMemory(
  options: CommentMemoryVerificationOptions,
): Promise<CommentMemoryVerificationResult> {
  if (!Number.isSafeInteger(options.prNumber) || options.prNumber < 1) {
    throw new Error(
      `Invalid PR number "${String(options.prNumber)}": expected a positive safe integer.`,
    );
  }
  const { owner, repo } = parseRepositorySlug(options.repository);
  const trimmedToken = options.token.trim();
  if (trimmedToken.length === 0) {
    throw new Error(
      "GITHUB_TOKEN is required to verify PR comment-memory origin.",
    );
  }
  const trustedBotLogin = resolveTrustedBotLogin(options.trustedBotLogin);
  const rawApiUrl = options.apiBaseUrl?.trim();
  const baseUrl =
    rawApiUrl && rawApiUrl.length > 0
      ? normalizeApiBaseUrl(rawApiUrl)
      : DEFAULT_GITHUB_API_URL;
  const octokit = new Octokit({
    auth: trimmedToken,
    baseUrl,
    log: SILENT_OCTOKIT_LOG,
    request: { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
  });

  let scannedComments = 0;
  const trustedBotBodies: string[] = [];
  const pageIterable = octokit.paginate.iterator(
    octokit.rest.issues.listComments,
    {
      owner,
      repo,
      issue_number: options.prNumber,
      per_page: 100,
    },
  );
  const pages = pageIterable[Symbol.asyncIterator]();

  while (true) {
    let nextPage;
    try {
      nextPage = await pages.next();
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause);
      throw new Error(
        `Comment-memory verification failed while fetching comments for ${owner}/${repo}#${options.prNumber}: ${detail}`,
        { cause },
      );
    }
    if (nextPage.done) {
      break;
    }
    const comments: unknown = nextPage.value.data;
    if (!Array.isArray(comments)) {
      throw new Error(
        `Comment-memory verification failed for ${owner}/${repo}#${options.prNumber}: GitHub API did not return a comment array.`,
      );
    }
    for (const comment of nextPage.value.data) {
      scannedComments += 1;
      const rawBody = typeof comment.body === "string" ? comment.body : "";
      const hasTrustedAuthor =
        comment.user?.login === trustedBotLogin &&
        comment.user?.type === TRUSTED_AUTHOR_TYPE;
      const hasProvenance = rawBody.includes(PROVENANCE_MARKER);

      if (hasTrustedAuthor && hasProvenance) {
        trustedBotBodies.push(normalizeLineEndings(rawBody));
        continue;
      }

      if (hasMemoryMarker(rawBody)) {
        const authorLogin = comment.user?.login ?? "unknown";
        const authorType = comment.user?.type ?? "unknown";
        const location = comment.html_url
          ? `comment #${comment.id} (${comment.html_url})`
          : `comment #${comment.id}`;
        const reason = !hasTrustedAuthor
          ? `untrusted author ${authorLogin} (type: ${authorType}; expected ${trustedBotLogin} with type ${TRUSTED_AUTHOR_TYPE})`
          : `missing gh-aw provenance marker (${PROVENANCE_MARKER})`;
        throw new Error(
          `Untrusted gh-aw comment-memory block detected in PR #${options.prNumber} ${location}: ${reason}. Remove the untrusted comment and rerun.`,
        );
      }
    }
  }

  const commentMemoryDir =
    options.commentMemoryDir ?? DEFAULT_COMMENT_MEMORY_DIR;
  const priorBaseline = await verifyMaterializedStateFile(
    commentMemoryDir,
    options.prNumber,
    trustedBotLogin,
    trustedBotBodies,
  );
  const removedUnrelatedFiles =
    priorBaseline !== null
      ? await removeUnrelatedMemoryFiles(commentMemoryDir)
      : [];

  return {
    scannedComments,
    removedUnrelatedFiles,
    priorBaseline: priorBaseline ?? { status: "missing" },
  };
}
