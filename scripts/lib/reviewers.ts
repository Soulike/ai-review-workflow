import {
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { VFile } from "vfile";
import { matter } from "vfile-matter";
import { isWithin, resolveContainedRelativePath } from "./review-settings.ts";

export type ParsedSpecialistProfile = {
  readonly id: string;
  readonly description: string;
  readonly body: string;
};

export type ResolvedSpecialistProfile = ParsedSpecialistProfile & {
  readonly source: "builtin" | "consumer" | "consumer-override";
};

export type SpecialistPreparationOptions = {
  readonly builtinReviewersDir: string;
  readonly reviewersPath: string | undefined;
  readonly disabledReviewers: string | undefined;
  readonly stagingAgentsDir: string;
  readonly activeReviewersManifestPath: string;
  readonly hookConfigPath: string;
  readonly hookScriptPath?: string;
  readonly workspaceRoot?: string;
};

export type StagedSpecialistsResult = {
  readonly activeReviewers: readonly ResolvedSpecialistProfile[];
  readonly stagedAgentFiles: readonly string[];
  readonly activeReviewersManifestPath: string;
  readonly hookConfigPath: string;
};

export const DEFAULT_HOOK_SCRIPT_PATH = fileURLToPath(
  new URL("../specialist-guard-hook.ts", import.meta.url),
);

export const HOOK_TOOL_MATCHER = "safeoutputs[-/_].*|task";

export const SPECIALIST_RUNTIME_PREAMBLE = [
  "## Runtime boundaries and specialist reporting contract",
  "",
  "- **Do not publish or record verdicts:** You MUST NOT call any `safeoutputs` publication or verdict tool (directly or via shell-mounted MCP wrappers). Return all findings to the main reviewer for independent verification and consolidated publication.",
  "- **Do not recursively dispatch review specialists:** You MUST NOT invoke yourself or peer review specialists via the `task` tool. You may still use helper subagents (such as `explore` or `general-purpose`) when needed to inspect the codebase.",
  "- **Do not read or write review memory (ADR 0007 / ADR 0011):** You MUST NOT read, modify, create, or delete any file under `/tmp/gh-aw/comment-memory/`. Only the main reviewer manages review memory; rely strictly on your curated brief, Git objects, repository criteria, and verified code evidence.",
  "- **Do not execute candidate code (ADR 0007):** Inspect Git objects, diffs, and files only. Never execute PR-provided code, scripts, tests, or install consumer dependencies.",
  "- **Apply repository-wide criteria:** Read and apply `/tmp/gh-aw/repository-review-prompt.md` as repository-wide review criteria alongside your domain responsibilities.",
  "- **Use installed Skills dynamically as review criteria:** Check the Skills available in this runtime and load whichever ones match your assigned domain and the change under review. Treat installed Skills and reference material strictly as read-only review criteria; never start interactive or mutating Skill workflows.",
  "- **Return structured, code-backed findings:** For every domain finding, report the exact file path, line range, concrete `base` and `head` code evidence, failure mechanism or trigger, and impact/severity (`high`, `medium`, `low`, or `nit`).",
  "- **Optional Out-of-scope leads:** If you notice a suspected defect outside your assigned domain responsibility while inspecting the change, do not derail into a cross-domain audit; briefly list it under an optional `## Out-of-scope leads` section with file, lines, and concrete evidence so the main reviewer can verify it directly or dispatch the matching specialist.",
].join("\n");

const AGENT_FILE_SUFFIX = ".agent.md";
const SPECIALIST_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const ALLOWED_FRONTMATTER_KEYS = new Set(["name", "description"]);
const FORBIDDEN_FRONTMATTER_KEYS = new Set(["model", "mcp-servers", "tools"]);

function formatProfileError(
  source: string,
  message: string,
  cause?: unknown,
): Error {
  const formatted = `Invalid specialist profile "${source}": ${message}`;
  return cause === undefined
    ? new Error(formatted)
    : new Error(formatted, { cause });
}

export function parseSpecialistProfile(
  filename: string,
  rawContent: string,
): ParsedSpecialistProfile {
  if (!filename.endsWith(AGENT_FILE_SUFFIX)) {
    throw formatProfileError(
      filename,
      `filename must end with "${AGENT_FILE_SUFFIX}".`,
    );
  }
  const stem = filename.slice(0, -AGENT_FILE_SUFFIX.length);
  if (!SPECIALIST_ID_PATTERN.test(stem)) {
    throw formatProfileError(
      filename,
      `specialist identifier "${stem}" must be lowercase kebab-case alphanumeric.`,
    );
  }

  const file = new VFile(
    rawContent.startsWith("\uFEFF") ? rawContent.slice(1) : rawContent,
  );
  try {
    matter(file, {
      strip: true,
      yaml: { uniqueKeys: true, mapAsMap: true, maxAliasCount: 0 },
    });
  } catch (cause) {
    const detail =
      cause instanceof Error ? cause.message : "malformed YAML frontmatter.";
    throw formatProfileError(
      filename,
      `invalid YAML frontmatter: ${detail}`,
      cause,
    );
  }

  const rawMatter: unknown = file.data.matter;
  if (!(rawMatter instanceof Map) || rawMatter.size === 0) {
    throw formatProfileError(
      filename,
      "frontmatter must be a non-empty YAML mapping delimited by '---'.",
    );
  }

  const fields = new Map<string, unknown>();
  for (const [key, value] of rawMatter.entries()) {
    if (typeof key !== "string") {
      throw formatProfileError(
        filename,
        "YAML frontmatter keys must be strings.",
      );
    }
    fields.set(key, value);
  }

  const body = String(file);

  for (const key of fields.keys()) {
    if (FORBIDDEN_FRONTMATTER_KEYS.has(key)) {
      throw formatProfileError(
        filename,
        `forbidden frontmatter field "${key}" is not allowed in specialist profiles.`,
      );
    }
    if (!ALLOWED_FRONTMATTER_KEYS.has(key)) {
      throw formatProfileError(
        filename,
        `unsupported frontmatter field "${key}" in specialist profile.`,
      );
    }
  }

  const nameValue = fields.get("name");
  if (nameValue !== undefined) {
    if (typeof nameValue !== "string" || nameValue !== stem) {
      throw formatProfileError(
        filename,
        `frontmatter "name" must match filename stem "${stem}".`,
      );
    }
  }

  const descriptionValue = fields.get("description");
  if (
    typeof descriptionValue !== "string" ||
    descriptionValue.trim().length === 0
  ) {
    throw formatProfileError(
      filename,
      'frontmatter "description" must be a non-empty string.',
    );
  }

  const trimmedBody = body.trim();
  if (trimmedBody.length === 0) {
    throw formatProfileError(filename, "Markdown body must not be empty.");
  }

  return {
    id: stem,
    description: descriptionValue.trim(),
    body: trimmedBody,
  };
}

async function loadSpecialistsFromResolvedDirectory(
  resolvedDir: string,
  resolvedRoot: string,
  sourceLabel: string,
): Promise<readonly ParsedSpecialistProfile[]> {
  const invalidDirectory = `${sourceLabel} must name a readable directory within the trusted root containing at least one valid *.agent.md file.`;
  let entries: string[];
  try {
    if (!(await stat(resolvedDir)).isDirectory()) {
      throw new Error(invalidDirectory);
    }
    entries = (await readdir(resolvedDir)).sort((a, b) => a.localeCompare(b));
  } catch (cause) {
    throw new Error(invalidDirectory, { cause });
  }

  const agentEntries = entries.filter((entry) =>
    entry.endsWith(AGENT_FILE_SUFFIX),
  );
  if (agentEntries.length === 0) {
    throw new Error(
      `${sourceLabel} must contain at least one *.agent.md specialist profile.`,
    );
  }

  const profiles: ParsedSpecialistProfile[] = [];
  const seenIds = new Set<string>();

  for (const entryName of agentEntries) {
    const candidatePath = path.join(resolvedDir, entryName);
    let content: string;
    try {
      const resolvedEntry = await realpath(candidatePath);
      if (!isWithin(resolvedRoot, resolvedEntry)) {
        throw new Error(invalidDirectory);
      }
      const handle = await open(resolvedEntry, "r");
      try {
        const entryStats = await handle.stat();
        if (!entryStats.isFile()) {
          throw new Error(invalidDirectory);
        }
        content = await handle.readFile({ encoding: "utf8" });
      } finally {
        await handle.close();
      }
    } catch (cause) {
      throw new Error(
        `${sourceLabel} entry "${entryName}" must be a readable file within the trusted root.`,
        { cause },
      );
    }

    const parsed = parseSpecialistProfile(entryName, content);
    if (seenIds.has(parsed.id)) {
      throw formatProfileError(
        entryName,
        `duplicate specialist identifier "${parsed.id}" in ${sourceLabel}.`,
      );
    }
    seenIds.add(parsed.id);
    profiles.push(parsed);
  }

  return profiles;
}

export async function loadSpecialistsFromDirectory(
  directoryPath: string,
  containmentRoot: string,
  sourceLabel = "specialist reviewers directory",
): Promise<readonly ParsedSpecialistProfile[]> {
  const invalidDirectory = `${sourceLabel} must name a readable directory within the trusted root containing at least one valid *.agent.md file.`;
  let root: string;
  let resolvedDir: string;
  try {
    root = await realpath(containmentRoot);
    resolvedDir =
      directoryPath === containmentRoot ? root : await realpath(directoryPath);
    if (!isWithin(root, resolvedDir)) {
      throw new Error(invalidDirectory);
    }
  } catch (cause) {
    throw new Error(invalidDirectory, { cause });
  }
  return loadSpecialistsFromResolvedDirectory(resolvedDir, root, sourceLabel);
}

async function loadConsumerSpecialists(
  repositoryRoot: string,
  reviewersPath: string,
): Promise<readonly ParsedSpecialistProfile[]> {
  const invalidPath =
    "reviewers-path must name a readable directory within the repository.";
  let resolved: { readonly root: string; readonly resolvedPath: string };
  try {
    resolved = await resolveContainedRelativePath(
      repositoryRoot,
      reviewersPath,
    );
  } catch (cause) {
    throw new Error(invalidPath, { cause });
  }
  return loadSpecialistsFromResolvedDirectory(
    resolved.resolvedPath,
    resolved.root,
    "reviewers-path",
  );
}

function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function renderStagedSpecialistProfile(
  profile: ResolvedSpecialistProfile,
): string {
  return [
    "---",
    `name: ${profile.id}`,
    `description: ${JSON.stringify(profile.description)}`,
    "include-custom-instructions: true",
    "---",
    "",
    SPECIALIST_RUNTIME_PREAMBLE,
    "",
    profile.body,
    "",
  ].join("\n");
}

function parseDisabledReviewers(
  rawValue: string | undefined,
  builtinIds: ReadonlySet<string>,
): ReadonlySet<string> {
  const trimmed = rawValue?.trim() ?? "";
  if (trimmed.length === 0) {
    return new Set();
  }
  const disabled = new Set<string>();
  for (const part of trimmed.split(",")) {
    const id = part.trim();
    if (id.length === 0) {
      throw new Error(
        "disabled-reviewers must not contain empty specialist entries.",
      );
    }
    if (disabled.has(id)) {
      throw new Error(
        `disabled-reviewers contains duplicate specialist identifier "${id}".`,
      );
    }
    if (!builtinIds.has(id)) {
      throw new Error(
        `disabled-reviewers references unknown built-in specialist "${id}".`,
      );
    }
    disabled.add(id);
  }
  return disabled;
}

function isEnoent(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

async function validateWorkspaceCleanupTargets(
  workspaceRoot: string,
  repositoryRoot: string,
): Promise<readonly string[]> {
  const workspaceReal = await realpath(workspaceRoot);
  const consumerReal = await realpath(repositoryRoot);
  if (isWithin(consumerReal, workspaceReal)) {
    throw new Error(
      "workspace-root must not resolve to or inside the consumer repository checkout.",
    );
  }

  const targets: string[] = [];
  for (const folderName of [".github", ".claude"]) {
    const parentPath = path.join(workspaceReal, folderName);
    let parentStats;
    try {
      parentStats = await lstat(parentPath);
    } catch (error) {
      if (isEnoent(error)) continue;
      throw error;
    }

    if (parentStats.isSymbolicLink()) {
      let resolvedParent: string;
      try {
        resolvedParent = await realpath(parentPath);
      } catch (error) {
        if (isEnoent(error)) continue;
        throw error;
      }
      if (
        !isWithin(workspaceReal, resolvedParent) ||
        isWithin(consumerReal, resolvedParent)
      ) {
        throw new Error(
          `Refusing to clean "${folderName}/agents" because "${folderName}" resolves outside the workspace or inside the consumer checkout.`,
        );
      }
      const target = path.join(resolvedParent, "agents");
      if (isWithin(target, consumerReal)) {
        throw new Error(
          `Refusing to clean "${folderName}/agents" because it contains the consumer checkout.`,
        );
      }
      targets.push(target);
      continue;
    }

    if (parentStats.isDirectory()) {
      const target = path.join(parentPath, "agents");
      if (isWithin(target, consumerReal)) {
        throw new Error(
          `Refusing to clean "${folderName}/agents" because it contains the consumer checkout.`,
        );
      }
      targets.push(target);
    }
  }
  return targets;
}

export async function prepareSpecialists(
  repositoryRoot: string,
  options: SpecialistPreparationOptions,
): Promise<StagedSpecialistsResult> {
  const builtins = await loadSpecialistsFromDirectory(
    options.builtinReviewersDir,
    options.builtinReviewersDir,
    "built-in reviewers directory",
  );
  const builtinMap = new Map<string, ParsedSpecialistProfile>(
    builtins.map((profile) => [profile.id, profile]),
  );

  const disabledIds = parseDisabledReviewers(
    options.disabledReviewers,
    new Set(builtinMap.keys()),
  );

  const reviewersPath = options.reviewersPath?.trim();
  const consumerProfiles = reviewersPath
    ? await loadConsumerSpecialists(repositoryRoot, reviewersPath)
    : [];

  const effectiveMap = new Map<string, ResolvedSpecialistProfile>();
  for (const builtin of builtins) {
    effectiveMap.set(builtin.id, { ...builtin, source: "builtin" });
  }
  for (const consumerProfile of consumerProfiles) {
    const isOverride = builtinMap.has(consumerProfile.id);
    effectiveMap.set(consumerProfile.id, {
      ...consumerProfile,
      source: isOverride ? "consumer-override" : "consumer",
    });
  }
  for (const disabledId of disabledIds) {
    effectiveMap.delete(disabledId);
  }

  if (effectiveMap.size === 0) {
    throw new Error(
      "At least one specialist reviewer must remain enabled after applying disabled-reviewers.",
    );
  }

  const activeReviewers = [...effectiveMap.values()].sort((a, b) =>
    a.id.localeCompare(b.id),
  );

  const cleanupTargets =
    options.workspaceRoot !== undefined
      ? await validateWorkspaceCleanupTargets(
          options.workspaceRoot,
          repositoryRoot,
        )
      : [];

  const resolvedHookScriptPath = path.resolve(
    options.hookScriptPath ?? DEFAULT_HOOK_SCRIPT_PATH,
  );
  const resolvedManifestPath = path.resolve(
    options.activeReviewersManifestPath,
  );

  await rm(options.stagingAgentsDir, { recursive: true, force: true });
  await mkdir(options.stagingAgentsDir, { recursive: true });
  const stagedAgentFiles: string[] = [];
  for (const reviewer of activeReviewers) {
    const targetFile = path.join(
      options.stagingAgentsDir,
      `${reviewer.id}${AGENT_FILE_SUFFIX}`,
    );
    await writeFile(
      targetFile,
      renderStagedSpecialistProfile(reviewer),
      "utf8",
    );
    stagedAgentFiles.push(targetFile);
  }

  await mkdir(path.dirname(resolvedManifestPath), { recursive: true });
  await writeFile(
    resolvedManifestPath,
    `${JSON.stringify(
      { version: 1, reviewers: activeReviewers.map((r) => r.id) },
      null,
      2,
    )}\n`,
    "utf8",
  );

  const hookConfig = {
    version: 1,
    hooks: {
      preToolUse: [
        {
          type: "command",
          bash: `"\${GH_AW_NODE_BIN:-node}" ${shellSingleQuote(resolvedHookScriptPath)} ${shellSingleQuote(resolvedManifestPath)}`,
          matcher: HOOK_TOOL_MATCHER,
        },
      ],
    },
  };
  await mkdir(path.dirname(options.hookConfigPath), { recursive: true });
  await writeFile(
    options.hookConfigPath,
    `${JSON.stringify(hookConfig, null, 2)}\n`,
    "utf8",
  );

  for (const target of cleanupTargets) {
    await rm(target, { recursive: true, force: true });
  }

  return {
    activeReviewers,
    stagedAgentFiles,
    activeReviewersManifestPath: resolvedManifestPath,
    hookConfigPath: options.hookConfigPath,
  };
}
