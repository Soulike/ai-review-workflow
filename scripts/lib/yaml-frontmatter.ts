import { isMap, isScalar, parseDocument } from "yaml";

export type ParsedFrontmatterDocument = {
  readonly fields: ReadonlyMap<string, unknown>;
  readonly body: string;
};

const OPENING_DELIMITER_PATTERN = /^---[ \t]*$/u;
const CLOSING_DELIMITER_PATTERN = /^(?:---|\.\.\.)[ \t]*$/u;

function yamlFrontmatterError(message: string, cause?: unknown): Error {
  const formatted = `Invalid YAML frontmatter: ${message}`;
  return cause === undefined
    ? new Error(formatted)
    : new Error(formatted, { cause });
}

function splitFrontmatter(rawContent: string): {
  readonly frontmatterSource: string;
  readonly body: string;
} {
  const withoutBom = rawContent.startsWith("\uFEFF")
    ? rawContent.slice(1)
    : rawContent;
  const normalized = withoutBom.replaceAll("\r\n", "\n");
  if (normalized.includes("\r")) {
    throw yamlFrontmatterError(
      "bare carriage return line endings are not supported.",
    );
  }

  const lines = normalized.split("\n");
  if (lines[0] === undefined || !OPENING_DELIMITER_PATTERN.test(lines[0])) {
    throw yamlFrontmatterError("missing opening delimiter ('---').");
  }

  const closingIndex = lines.findIndex(
    (line, index) => index > 0 && CLOSING_DELIMITER_PATTERN.test(line),
  );
  if (closingIndex === -1) {
    throw yamlFrontmatterError("missing closing delimiter ('---' or '...').");
  }

  const frontmatterSource = lines.slice(1, closingIndex).join("\n");
  if (frontmatterSource.trim().length === 0) {
    throw yamlFrontmatterError("frontmatter must not be empty.");
  }

  return {
    frontmatterSource,
    body: lines.slice(closingIndex + 1).join("\n"),
  };
}

export function parseYamlFrontmatterDocument(
  rawContent: string,
): ParsedFrontmatterDocument {
  const { frontmatterSource, body } = splitFrontmatter(rawContent);
  const doc = parseDocument(frontmatterSource, { uniqueKeys: true });

  const firstError = doc.errors[0];
  if (firstError !== undefined) {
    throw yamlFrontmatterError(firstError.message, firstError);
  }
  if (!isMap(doc.contents)) {
    throw yamlFrontmatterError("frontmatter must be a mapping.");
  }

  for (const pair of doc.contents.items) {
    if (!isScalar(pair.key) || typeof pair.key.value !== "string") {
      throw yamlFrontmatterError("frontmatter keys must be strings.");
    }
  }

  let materialized: unknown;
  try {
    materialized = doc.toJS({ mapAsMap: true });
  } catch (cause) {
    const detail =
      cause instanceof Error ? cause.message : "failed to materialize YAML.";
    throw yamlFrontmatterError(detail, cause);
  }

  if (!(materialized instanceof Map)) {
    throw yamlFrontmatterError("frontmatter must be a mapping.");
  }

  const fields = new Map<string, unknown>();
  for (const [key, value] of materialized.entries()) {
    if (typeof key !== "string") {
      throw yamlFrontmatterError("frontmatter keys must be strings.");
    }
    fields.set(key, value);
  }

  return { fields, body };
}
