import {
  mkdir,
  open,
  readdir,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { VFile } from "vfile";
import { matter } from "vfile-matter";
import { isWithin, resolveContainedRelativePath } from "./review-settings.ts";

export type ParsedChecklist = {
  readonly id: string;
  readonly description: string;
  readonly body: string;
};

export type StagedConsumerChecklist = ParsedChecklist & {
  readonly displayId: `consumer:${string}`;
  readonly stagedPath: string;
};

export type ConsumerChecklistStagingOptions = {
  readonly checklistsPath: string | undefined;
  readonly stagingChecklistsDir: string;
};

export type StagedConsumerChecklistsResult = {
  readonly checklists: readonly StagedConsumerChecklist[];
  readonly indexSection: string | null;
};

export const DEFAULT_CONSUMER_CHECKLISTS_DIR = "/tmp/gh-aw/consumer-checklists";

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

  return checklists.sort((a, b) => a.id.localeCompare(b.id));
}

export async function loadConsumerChecklists(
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

function renderConsumerChecklistsIndex(
  checklists: readonly StagedConsumerChecklist[],
): string {
  const lines = [
    "## Additional consumer review checklists",
    "",
    "Read a consumer checklist file on demand only when its applicability boundary matches the pull request diff and affected responsibilities. Apply matching checklists additively alongside `workflow-review-pull-request`'s built-in review checklists and record each applied consumer checklist by its `consumer:<id>` identifier in the review metadata footer.",
    "",
  ];
  for (const checklist of checklists) {
    lines.push(
      `- **${formatMarkdownCodeSpan(checklist.displayId)}** — ${formatMarkdownCodeSpan(checklist.stagedPath)}`,
    );
    for (const descLine of checklist.description.split(/\r?\n/u)) {
      lines.push(`  ${descLine}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

export async function stageConsumerChecklists(
  repositoryRoot: string,
  options: ConsumerChecklistStagingOptions,
): Promise<StagedConsumerChecklistsResult> {
  const resolvedStagingDir = path.resolve(options.stagingChecklistsDir);
  const checklistsPath = options.checklistsPath?.trim() ?? "";
  if (checklistsPath.length === 0) {
    await rm(resolvedStagingDir, { recursive: true, force: true });
    return {
      checklists: [],
      indexSection: null,
    };
  }

  const parsedChecklists = await loadConsumerChecklists(
    repositoryRoot,
    checklistsPath,
  );

  await rm(resolvedStagingDir, { recursive: true, force: true });
  await mkdir(resolvedStagingDir, { recursive: true });
  const stagedChecklists: StagedConsumerChecklist[] = [];
  for (const checklist of parsedChecklists) {
    const stagedPath = path.join(
      resolvedStagingDir,
      `${checklist.id}${CHECKLIST_FILE_SUFFIX}`,
    );
    await writeFile(stagedPath, `${checklist.body}\n`, "utf8");
    stagedChecklists.push({
      ...checklist,
      displayId: `consumer:${checklist.id}`,
      stagedPath,
    });
  }

  return {
    checklists: stagedChecklists,
    indexSection: renderConsumerChecklistsIndex(stagedChecklists),
  };
}
