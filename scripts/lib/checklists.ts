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
import { HOOK_TOOL_MATCHER } from "./subagent-guard.ts";

export type ParsedChecklist = {
  readonly id: string;
  readonly description: string;
  readonly body: string;
};

export type ResolvedChecklist = ParsedChecklist & {
  readonly source: "builtin" | "consumer" | "consumer-override";
};

export type ChecklistPreparationOptions = {
  readonly builtinChecklistsDir: string;
  readonly checklistsPath: string | undefined;
  readonly disabledChecklists: string | undefined;
  readonly stagingChecklistsDir: string;
  readonly checklistsIndexPath: string;
  readonly hookConfigPath: string;
  readonly hookScriptPath?: string;
  readonly workspaceRoot?: string;
};

export type StagedChecklistsResult = {
  readonly activeChecklists: readonly ResolvedChecklist[];
  readonly stagedChecklistFiles: readonly string[];
  readonly checklistsIndexPath: string;
  readonly hookConfigPath: string;
};

export const DEFAULT_HOOK_SCRIPT_PATH = fileURLToPath(
  new URL("../subagent-guard-hook.ts", import.meta.url),
);

const CHECKLIST_FILE_SUFFIX = ".md";
const CHECKLIST_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const ALLOWED_FRONTMATTER_KEYS = new Set(["name", "description"]);

function formatChecklistError(
  source: string,
  message: string,
  cause?: unknown,
): Error {
  const formatted = `Invalid review checklist "${source}": ${message}`;
  return cause === undefined
    ? new Error(formatted)
    : new Error(formatted, { cause });
}

export function parseChecklist(
  filename: string,
  rawContent: string,
): ParsedChecklist {
  if (!filename.endsWith(CHECKLIST_FILE_SUFFIX)) {
    throw formatChecklistError(
      filename,
      `filename must end with "${CHECKLIST_FILE_SUFFIX}".`,
    );
  }
  const stem = filename.slice(0, -CHECKLIST_FILE_SUFFIX.length);
  if (!CHECKLIST_ID_PATTERN.test(stem)) {
    throw formatChecklistError(
      filename,
      `checklist identifier "${stem}" must be lowercase kebab-case alphanumeric.`,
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
    throw formatChecklistError(
      filename,
      `invalid YAML frontmatter: ${detail}`,
      cause,
    );
  }

  const rawMatter: unknown = file.data.matter;
  if (!(rawMatter instanceof Map) || rawMatter.size === 0) {
    throw formatChecklistError(
      filename,
      "frontmatter must be a non-empty YAML mapping delimited by '---'.",
    );
  }

  const fields = new Map<string, unknown>();
  for (const [key, value] of rawMatter.entries()) {
    if (typeof key !== "string") {
      throw formatChecklistError(
        filename,
        "YAML frontmatter keys must be strings.",
      );
    }
    fields.set(key, value);
  }

  const body = String(file);

  for (const key of fields.keys()) {
    if (!ALLOWED_FRONTMATTER_KEYS.has(key)) {
      throw formatChecklistError(
        filename,
        `unsupported frontmatter field "${key}" in review checklist.`,
      );
    }
  }

  const nameValue = fields.get("name");
  if (nameValue !== undefined) {
    if (typeof nameValue !== "string" || nameValue !== stem) {
      throw formatChecklistError(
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
    throw formatChecklistError(
      filename,
      'frontmatter "description" must be a non-empty string.',
    );
  }

  const trimmedBody = body.trim();
  if (trimmedBody.length === 0) {
    throw formatChecklistError(filename, "Markdown body must not be empty.");
  }

  return {
    id: stem,
    description: descriptionValue.trim(),
    body: trimmedBody,
  };
}

async function loadChecklistsFromResolvedDirectory(
  resolvedDir: string,
  resolvedRoot: string,
  sourceLabel: string,
): Promise<readonly ParsedChecklist[]> {
  const invalidDirectory = `${sourceLabel} must name a readable directory within the trusted root containing at least one valid *.md checklist file.`;
  let entries: string[];
  try {
    if (!(await stat(resolvedDir)).isDirectory()) {
      throw new Error(invalidDirectory);
    }
    entries = (await readdir(resolvedDir)).sort((a, b) => a.localeCompare(b));
  } catch (cause) {
    throw new Error(invalidDirectory, { cause });
  }

  const markdownEntries = entries.filter((entry) =>
    entry.endsWith(CHECKLIST_FILE_SUFFIX),
  );
  if (markdownEntries.length === 0) {
    throw new Error(
      `${sourceLabel} must contain at least one *.md review checklist.`,
    );
  }

  const checklists: ParsedChecklist[] = [];
  const seenIds = new Set<string>();

  for (const entryName of markdownEntries) {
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

    const parsed = parseChecklist(entryName, content);
    if (seenIds.has(parsed.id)) {
      throw formatChecklistError(
        entryName,
        `duplicate checklist identifier "${parsed.id}" in ${sourceLabel}.`,
      );
    }
    seenIds.add(parsed.id);
    checklists.push(parsed);
  }

  return checklists;
}

export async function loadChecklistsFromDirectory(
  directoryPath: string,
  containmentRoot: string,
  sourceLabel = "review checklists directory",
): Promise<readonly ParsedChecklist[]> {
  const invalidDirectory = `${sourceLabel} must name a readable directory within the trusted root containing at least one valid *.md checklist file.`;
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
  return loadChecklistsFromResolvedDirectory(resolvedDir, root, sourceLabel);
}

async function loadConsumerChecklists(
  repositoryRoot: string,
  checklistsPath: string,
): Promise<readonly ParsedChecklist[]> {
  const invalidPath =
    "checklists-path must name a readable directory within the repository.";
  let resolved: { readonly root: string; readonly resolvedPath: string };
  try {
    resolved = await resolveContainedRelativePath(
      repositoryRoot,
      checklistsPath,
    );
  } catch (cause) {
    throw new Error(invalidPath, { cause });
  }
  return loadChecklistsFromResolvedDirectory(
    resolved.resolvedPath,
    resolved.root,
    "checklists-path",
  );
}

function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function formatMarkdownCodeSpan(value: string): string {
  const runs = value.match(/`+/gu);
  const fenceLength =
    runs === null ? 1 : Math.max(...runs.map((run) => run.length)) + 1;
  const fence = "`".repeat(fenceLength);
  const needsPadding =
    value.startsWith("`") ||
    value.endsWith("`") ||
    (value.startsWith(" ") && value.endsWith(" ") && value.trim().length > 0);
  return needsPadding
    ? `${fence} ${value} ${fence}`
    : `${fence}${value}${fence}`;
}

function renderChecklistsIndex(
  entries: ReadonlyArray<{
    readonly checklist: ResolvedChecklist;
    readonly stagedPath: string;
  }>,
): string {
  const lines = [
    "# Available review checklists",
    "",
    "Read a checklist file on demand only when its applicability boundary matches the pull request diff and affected responsibilities.",
    "",
  ];
  for (const { checklist, stagedPath } of entries) {
    lines.push(
      `- **${formatMarkdownCodeSpan(checklist.id)}** — ${formatMarkdownCodeSpan(stagedPath)}`,
    );
    for (const descLine of checklist.description.split(/\r?\n/u)) {
      lines.push(`  ${descLine}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

function parseDisabledChecklists(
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
        "disabled-checklists must not contain empty checklist entries.",
      );
    }
    if (disabled.has(id)) {
      throw new Error(
        `disabled-checklists contains duplicate checklist identifier "${id}".`,
      );
    }
    if (!builtinIds.has(id)) {
      throw new Error(
        `disabled-checklists references unknown built-in checklist "${id}".`,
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

export async function prepareChecklists(
  repositoryRoot: string,
  options: ChecklistPreparationOptions,
): Promise<StagedChecklistsResult> {
  const builtins = await loadChecklistsFromDirectory(
    options.builtinChecklistsDir,
    options.builtinChecklistsDir,
    "built-in checklists directory",
  );
  const builtinMap = new Map<string, ParsedChecklist>(
    builtins.map((checklist) => [checklist.id, checklist]),
  );

  const disabledIds = parseDisabledChecklists(
    options.disabledChecklists,
    new Set(builtinMap.keys()),
  );

  const checklistsPath = options.checklistsPath?.trim();
  const consumerChecklists = checklistsPath
    ? await loadConsumerChecklists(repositoryRoot, checklistsPath)
    : [];

  const effectiveMap = new Map<string, ResolvedChecklist>();
  for (const builtin of builtins) {
    effectiveMap.set(builtin.id, { ...builtin, source: "builtin" });
  }
  for (const consumerChecklist of consumerChecklists) {
    const isOverride = builtinMap.has(consumerChecklist.id);
    effectiveMap.set(consumerChecklist.id, {
      ...consumerChecklist,
      source: isOverride ? "consumer-override" : "consumer",
    });
  }
  for (const disabledId of disabledIds) {
    effectiveMap.delete(disabledId);
  }

  if (effectiveMap.size === 0) {
    throw new Error(
      "At least one review checklist must remain enabled after applying disabled-checklists.",
    );
  }

  const activeChecklists = [...effectiveMap.values()].sort((a, b) =>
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
  const resolvedStagingDir = path.resolve(options.stagingChecklistsDir);
  const resolvedIndexPath = path.resolve(options.checklistsIndexPath);

  await rm(resolvedStagingDir, { recursive: true, force: true });
  await mkdir(resolvedStagingDir, { recursive: true });
  const stagedEntries: Array<{
    readonly checklist: ResolvedChecklist;
    readonly stagedPath: string;
  }> = [];
  for (const checklist of activeChecklists) {
    const targetFile = path.join(
      resolvedStagingDir,
      `${checklist.id}${CHECKLIST_FILE_SUFFIX}`,
    );
    await writeFile(targetFile, `${checklist.body}\n`, "utf8");
    stagedEntries.push({ checklist, stagedPath: targetFile });
  }

  await mkdir(path.dirname(resolvedIndexPath), { recursive: true });
  await writeFile(
    resolvedIndexPath,
    renderChecklistsIndex(stagedEntries),
    "utf8",
  );

  const hookConfig = {
    version: 1,
    hooks: {
      preToolUse: [
        {
          type: "command",
          bash: `"\${GH_AW_NODE_BIN:-node}" ${shellSingleQuote(resolvedHookScriptPath)}`,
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
    activeChecklists,
    stagedChecklistFiles: stagedEntries.map((entry) => entry.stagedPath),
    checklistsIndexPath: resolvedIndexPath,
    hookConfigPath: options.hookConfigPath,
  };
}
