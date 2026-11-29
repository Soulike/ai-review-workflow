export type YamlValue =
  | string
  | number
  | boolean
  | null
  | readonly YamlValue[]
  | ReadonlyMap<string, YamlValue>;

export type ParsedFrontmatterDocument = {
  readonly fields: ReadonlyMap<string, YamlValue>;
  readonly body: string;
};

const DOUBLE_QUOTED_ESCAPES = new Map<string, string>([
  ['"', '"'],
  ["\\", "\\"],
  ["/", "/"],
  ["0", "\0"],
  ["a", "\x07"],
  ["b", "\b"],
  ["t", "\t"],
  ["\t", "\t"],
  ["n", "\n"],
  ["v", "\v"],
  ["f", "\f"],
  ["r", "\r"],
  ["e", "\x1b"],
  [" ", " "],
  ["N", "\u0085"],
  ["_", "\u00A0"],
  ["L", "\u2028"],
  ["P", "\u2029"],
]);

function formatYamlError(source: string, message: string): Error {
  return new Error(`Invalid specialist profile "${source}": ${message}`);
}

function measureIndent(
  line: string,
  source: string,
  lineNumber: number,
): number {
  let indent = 0;
  while (indent < line.length) {
    const ch = line[indent];
    if (ch === " ") {
      indent += 1;
    } else if (ch === "\t") {
      throw formatYamlError(
        source,
        `tab indentation is not allowed in YAML frontmatter (line ${lineNumber}).`,
      );
    } else {
      break;
    }
  }
  return indent;
}

function isBlankOrComment(trimmed: string): boolean {
  return trimmed.length === 0 || trimmed.startsWith("#");
}

function isBlockSequenceIndicator(trimmed: string): boolean {
  return (
    trimmed === "-" || trimmed.startsWith("- ") || trimmed.startsWith("-\t")
  );
}

function stripInlineComment(text: string): {
  value: string;
  hadComment: boolean;
} {
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "#") {
      const prev = i > 0 ? text[i - 1] : undefined;
      if (prev === " " || prev === "\t") {
        return { value: text.slice(0, i).trimEnd(), hadComment: true };
      }
    }
  }
  return { value: text.trimEnd(), hadComment: false };
}

function hasInvalidPlainColon(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === ":") {
      const next = text[i + 1];
      if (next === undefined || next === " " || next === "\t") {
        return true;
      }
    }
  }
  return false;
}

function classifyPlainScalar(text: string): string | number | boolean | null {
  if (
    text === "" ||
    text === "~" ||
    text === "null" ||
    text === "Null" ||
    text === "NULL"
  ) {
    return null;
  }
  if (text === "true" || text === "True" || text === "TRUE") return true;
  if (text === "false" || text === "False" || text === "FALSE") return false;
  if (/^[+-]?(?:0|[1-9][0-9]*)$/u.test(text)) return Number(text);
  if (/^0o[0-7]+$/u.test(text)) return Number.parseInt(text.slice(2), 8);
  if (/^0x[0-9a-fA-F]+$/u.test(text)) return Number.parseInt(text.slice(2), 16);
  if (
    /^[+-]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][+-]?[0-9]+)?$/u.test(text)
  ) {
    return Number(text);
  }
  if (/^[+-]?\.(?:inf|Inf|INF)$/u.test(text)) {
    return text.startsWith("-") ? -Infinity : Infinity;
  }
  if (/^\.(?:nan|NaN|NAN)$/u.test(text)) return Number.NaN;
  return text;
}

function decodeHexEscape(
  sourceText: string,
  start: number,
  length: number,
  source: string,
): { char: string; nextPos: number } {
  const hex = sourceText.slice(start, start + length);
  if (hex.length !== length || !/^[0-9a-fA-F]+$/u.test(hex)) {
    throw formatYamlError(
      source,
      "invalid hexadecimal escape sequence in string.",
    );
  }
  const codePoint = Number.parseInt(hex, 16);
  if (codePoint > 0x10ffff) {
    throw formatYamlError(source, "Unicode escape code point out of range.");
  }
  return { char: String.fromCodePoint(codePoint), nextPos: start + length };
}

function foldQuotedBreak(
  text: string,
  startPos: number,
): { folded: string; nextPos: number } {
  let pos = startPos + 1;
  let emptyLines = 0;
  while (pos < text.length) {
    while (pos < text.length && (text[pos] === " " || text[pos] === "\t")) {
      pos += 1;
    }
    if (text[pos] === "\n") {
      emptyLines += 1;
      pos += 1;
    } else {
      break;
    }
  }
  return {
    folded: emptyLines === 0 ? " " : "\n".repeat(emptyLines),
    nextPos: pos,
  };
}

function decodeDoubleQuotedContent(
  text: string,
  startPos: number,
  source: string,
): { value: string; endPos: number } {
  let pos = startPos;
  let result = "";

  while (pos < text.length) {
    const ch = text[pos];
    if (ch === '"') {
      return { value: result, endPos: pos + 1 };
    }
    if (ch === "\\") {
      pos += 1;
      const esc = text[pos];
      if (esc === undefined) {
        throw formatYamlError(
          source,
          "unterminated escape in double-quoted string.",
        );
      }
      if (esc === "\n" || esc === " " || esc === "\t") {
        let lookahead = pos;
        while (
          lookahead < text.length &&
          (text[lookahead] === " " || text[lookahead] === "\t")
        ) {
          lookahead += 1;
        }
        if (text[lookahead] === "\n") {
          pos = lookahead + 1;
          while (
            pos < text.length &&
            (text[pos] === " " || text[pos] === "\t")
          ) {
            pos += 1;
          }
          continue;
        }
      }
      const simple = DOUBLE_QUOTED_ESCAPES.get(esc);
      if (simple !== undefined) {
        result += simple;
        pos += 1;
        continue;
      }
      if (esc === "x" || esc === "u" || esc === "U") {
        const hexLength = esc === "x" ? 2 : esc === "u" ? 4 : 8;
        const decoded = decodeHexEscape(text, pos + 1, hexLength, source);
        result += decoded.char;
        pos = decoded.nextPos;
        continue;
      }
      throw formatYamlError(
        source,
        `unsupported escape sequence "\\${esc}" in double-quoted string.`,
      );
    }
    if (ch === "\n") {
      result = result.replace(/[ \t]+$/u, "");
      const folded = foldQuotedBreak(text, pos);
      result += folded.folded;
      pos = folded.nextPos;
      continue;
    }
    result += ch;
    pos += 1;
  }

  throw formatYamlError(
    source,
    "unclosed double-quoted string in YAML frontmatter.",
  );
}

function decodeSingleQuotedContent(
  text: string,
  startPos: number,
  source: string,
): { value: string; endPos: number } {
  let pos = startPos;
  let result = "";

  while (pos < text.length) {
    const ch = text[pos];
    if (ch === "'") {
      if (text[pos + 1] === "'") {
        result += "'";
        pos += 2;
        continue;
      }
      return { value: result, endPos: pos + 1 };
    }
    if (ch === "\n") {
      result = result.replace(/[ \t]+$/u, "");
      const folded = foldQuotedBreak(text, pos);
      result += folded.folded;
      pos = folded.nextPos;
      continue;
    }
    result += ch;
    pos += 1;
  }

  throw formatYamlError(
    source,
    "unclosed single-quoted string in YAML frontmatter.",
  );
}

function findDoubleQuotedEnd(
  text: string,
  startPos: number,
): number | undefined {
  let pos = startPos;
  while (pos < text.length) {
    const ch = text[pos];
    if (ch === "\\") {
      pos += 2;
      continue;
    }
    if (ch === '"') return pos + 1;
    pos += 1;
  }
  return undefined;
}

function findSingleQuotedEnd(
  text: string,
  startPos: number,
): number | undefined {
  let pos = startPos;
  while (pos < text.length) {
    const ch = text[pos];
    if (ch === "'") {
      if (text[pos + 1] === "'") {
        pos += 2;
        continue;
      }
      return pos + 1;
    }
    pos += 1;
  }
  return undefined;
}

function assertTrailingCommentOnly(
  remainder: string,
  source: string,
  lineNumber: number,
): void {
  const trimmed = remainder.trim();
  if (trimmed.length === 0) return;
  if (
    trimmed.startsWith("#") &&
    (remainder.startsWith(" ") || remainder.startsWith("\t"))
  ) {
    return;
  }
  throw formatYamlError(
    source,
    `unexpected trailing content in YAML frontmatter (line ${lineNumber}).`,
  );
}

function parseQuotedScalarLines(
  lines: readonly string[],
  startIndex: number,
  parentIndent: number,
  initialRest: string,
  source: string,
): { value: string; nextIndex: number } {
  const quoteChar = initialRest[0];
  let combined = initialRest;
  let index = startIndex;

  while (true) {
    const endCheck =
      quoteChar === '"'
        ? findDoubleQuotedEnd(combined, 1)
        : findSingleQuotedEnd(combined, 1);
    if (endCheck !== undefined) {
      const decoded =
        quoteChar === '"'
          ? decodeDoubleQuotedContent(combined, 1, source)
          : decodeSingleQuotedContent(combined, 1, source);
      assertTrailingCommentOnly(
        combined.slice(decoded.endPos),
        source,
        index + 1,
      );
      return { value: decoded.value, nextIndex: index + 1 };
    }
    index += 1;
    const nextLine = lines[index];
    if (nextLine === undefined) {
      throw formatYamlError(
        source,
        `unclosed ${quoteChar === '"' ? "double" : "single"}-quoted string in YAML frontmatter.`,
      );
    }
    const indent = measureIndent(nextLine, source, index + 1);
    if (nextLine.trim().length > 0 && indent <= parentIndent) {
      throw formatYamlError(
        source,
        `unclosed ${quoteChar === '"' ? "double" : "single"}-quoted string in YAML frontmatter.`,
      );
    }
    combined += `\n${nextLine}`;
  }
}

function foldBlockScalarLines(contentLines: readonly string[]): string {
  let result = "";
  let index = 0;
  let prevWasMoreIndented = false;

  while (index < contentLines.length) {
    const line = contentLines[index];
    if (line === undefined) break;

    if (line === "") {
      let emptyCount = 0;
      while (index < contentLines.length && contentLines[index] === "") {
        emptyCount += 1;
        index += 1;
      }
      if (result.length === 0) {
        result += "\n".repeat(emptyCount);
      } else if (index < contentLines.length) {
        const nextLine = contentLines[index];
        const nextIsMoreIndented =
          nextLine !== undefined &&
          (nextLine.startsWith(" ") || nextLine.startsWith("\t"));
        result +=
          prevWasMoreIndented || nextIsMoreIndented
            ? "\n".repeat(emptyCount + 1)
            : "\n".repeat(emptyCount);
      }
      continue;
    }

    const isMoreIndented = line.startsWith(" ") || line.startsWith("\t");
    if (result.length > 0 && !result.endsWith("\n")) {
      result += prevWasMoreIndented || isMoreIndented ? "\n" : " ";
    }
    result += line;
    prevWasMoreIndented = isMoreIndented;
    index += 1;
  }

  return result;
}

function parseBlockScalar(
  lines: readonly string[],
  startIndex: number,
  parentIndent: number,
  headerText: string,
  source: string,
): { value: string; nextIndex: number } {
  const style = headerText[0];
  if (style !== "|" && style !== ">") {
    throw formatYamlError(source, "invalid block scalar header.");
  }

  let headerBody = headerText.slice(1);
  const commentIndex = headerBody.search(/[ \t]+#/u);
  if (commentIndex !== -1) headerBody = headerBody.slice(0, commentIndex);
  headerBody = headerBody.trim();

  let chomp: "clip" | "strip" | "keep" = "clip";
  let explicitIndent: number | undefined;
  for (const ch of headerBody) {
    if (ch === "-" || ch === "+") {
      if (chomp !== "clip") {
        throw formatYamlError(
          source,
          `invalid block scalar header "${headerText}" (line ${startIndex + 1}).`,
        );
      }
      chomp = ch === "-" ? "strip" : "keep";
    } else if (ch >= "1" && ch <= "9") {
      if (explicitIndent !== undefined) {
        throw formatYamlError(
          source,
          `invalid block scalar header "${headerText}" (line ${startIndex + 1}).`,
        );
      }
      explicitIndent = Number(ch);
    } else {
      throw formatYamlError(
        source,
        `invalid block scalar header "${headerText}" (line ${startIndex + 1}).`,
      );
    }
  }

  let contentIndent =
    explicitIndent !== undefined ? parentIndent + explicitIndent : undefined;
  const leadingBlanks: number[] = [];
  const trailingBlanks: number[] = [];
  const contentLines: string[] = [];
  let index = startIndex + 1;

  const flushBlanks = (blanks: number[], indentWidth: number) => {
    for (const blankSpaces of blanks) {
      contentLines.push(
        blankSpaces > indentWidth ? " ".repeat(blankSpaces - indentWidth) : "",
      );
    }
    blanks.length = 0;
  };

  while (index < lines.length) {
    const line = lines[index];
    if (line === undefined) break;
    const indent = measureIndent(line, source, index + 1);
    if (indent === line.length) {
      if (contentIndent === undefined) {
        leadingBlanks.push(indent);
      } else if (indent > contentIndent) {
        flushBlanks(trailingBlanks, contentIndent);
        contentLines.push(" ".repeat(indent - contentIndent));
      } else {
        trailingBlanks.push(indent);
      }
      index += 1;
      continue;
    }

    if (indent <= parentIndent) break;

    if (contentIndent === undefined) {
      contentIndent = indent;
      for (const blankSpaces of leadingBlanks) {
        if (blankSpaces > contentIndent) {
          throw formatYamlError(
            source,
            `leading blank line in block scalar exceeds content indentation (line ${index + 1}).`,
          );
        }
        contentLines.push("");
      }
      leadingBlanks.length = 0;
    } else if (indent < contentIndent) {
      break;
    } else if (trailingBlanks.length > 0) {
      flushBlanks(trailingBlanks, contentIndent);
    }

    contentLines.push(line.slice(contentIndent));
    index += 1;
  }

  let body: string;
  if (contentLines.length === 0) {
    body = chomp === "keep" ? "\n".repeat(leadingBlanks.length) : "";
  } else if (style === "|") {
    body = contentLines.join("\n");
  } else {
    body = foldBlockScalarLines(contentLines);
  }

  if (contentLines.length > 0) {
    if (chomp === "clip") body += "\n";
    else if (chomp === "keep")
      body += `\n${"\n".repeat(trailingBlanks.length)}`;
  }

  return { value: body, nextIndex: index };
}

function parsePlainScalarLines(
  lines: readonly string[],
  startIndex: number,
  parentIndent: number,
  initialRest: string,
  source: string,
): { value: YamlValue; nextIndex: number } {
  const first = stripInlineComment(initialRest);
  if (hasInvalidPlainColon(first.value)) {
    throw formatYamlError(
      source,
      `unquoted colon followed by whitespace in plain scalar (line ${startIndex + 1}).`,
    );
  }

  let text = first.value.trim();
  let index = startIndex + 1;
  if (first.hadComment) {
    return { value: classifyPlainScalar(text), nextIndex: index };
  }

  let pendingBlanks = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (line === undefined) break;
    const indent = measureIndent(line, source, index + 1);
    const trimmed = line.slice(indent);
    if (trimmed.length === 0) {
      pendingBlanks += 1;
      index += 1;
      continue;
    }
    if (trimmed.startsWith("#") || indent <= parentIndent) break;

    const stripped = stripInlineComment(trimmed);
    if (hasInvalidPlainColon(stripped.value)) {
      throw formatYamlError(
        source,
        `unquoted colon followed by whitespace in plain scalar (line ${index + 1}).`,
      );
    }
    text += pendingBlanks === 0 ? " " : "\n".repeat(pendingBlanks);
    text += stripped.value.trim();
    pendingBlanks = 0;
    index += 1;
    if (stripped.hadComment) break;
  }

  return { value: classifyPlainScalar(text), nextIndex: index };
}

class FlowParser {
  private pos = 0;
  private readonly text: string;
  private readonly source: string;

  constructor(text: string, source: string) {
    this.text = text;
    this.source = source;
  }

  parseRoot(): YamlValue {
    this.skipSpaceAndComments();
    const value = this.parseValue();
    this.skipSpaceAndComments();
    if (this.pos < this.text.length) {
      throw formatYamlError(
        this.source,
        "unexpected trailing characters after flow collection in YAML frontmatter.",
      );
    }
    return value;
  }

  private skipSpaceAndComments(): void {
    while (this.pos < this.text.length) {
      const ch = this.text[this.pos];
      if (ch === " " || ch === "\t" || ch === "\n") {
        this.pos += 1;
        continue;
      }
      if (ch === "#") {
        while (this.pos < this.text.length && this.text[this.pos] !== "\n") {
          this.pos += 1;
        }
        continue;
      }
      break;
    }
  }

  private parseValue(): YamlValue {
    this.skipSpaceAndComments();
    const ch = this.text[this.pos];
    if (ch === "[") return this.parseSequence();
    if (ch === "{") return this.parseMapping();
    if (ch === '"') {
      const decoded = decodeDoubleQuotedContent(
        this.text,
        this.pos + 1,
        this.source,
      );
      this.pos = decoded.endPos;
      return decoded.value;
    }
    if (ch === "'") {
      const decoded = decodeSingleQuotedContent(
        this.text,
        this.pos + 1,
        this.source,
      );
      this.pos = decoded.endPos;
      return decoded.value;
    }
    if (
      ch === undefined ||
      ch === "]" ||
      ch === "}" ||
      ch === "," ||
      ch === "&" ||
      ch === "*" ||
      ch === "!"
    ) {
      throw formatYamlError(
        this.source,
        "malformed flow value in YAML frontmatter.",
      );
    }
    return this.parseFlowPlainScalar();
  }

  private parseSequence(): readonly YamlValue[] {
    this.pos += 1;
    const items: YamlValue[] = [];
    this.skipSpaceAndComments();
    if (this.text[this.pos] === "]") {
      this.pos += 1;
      return items;
    }
    while (this.pos < this.text.length) {
      items.push(this.parseValue());
      this.skipSpaceAndComments();
      const ch = this.text[this.pos];
      if (ch === "]") {
        this.pos += 1;
        return items;
      }
      if (ch !== ",") {
        throw formatYamlError(
          this.source,
          "expected ',' or ']' in flow sequence in YAML frontmatter.",
        );
      }
      this.pos += 1;
      this.skipSpaceAndComments();
      if (this.text[this.pos] === "]") {
        this.pos += 1;
        return items;
      }
    }
    throw formatYamlError(
      this.source,
      "unclosed '[' flow sequence in YAML frontmatter.",
    );
  }

  private parseMapping(): ReadonlyMap<string, YamlValue> {
    this.pos += 1;
    const map = new Map<string, YamlValue>();
    this.skipSpaceAndComments();
    if (this.text[this.pos] === "}") {
      this.pos += 1;
      return map;
    }
    while (this.pos < this.text.length) {
      const key = this.parseFlowKey();
      this.skipSpaceAndComments();
      if (this.text[this.pos] !== ":") {
        throw formatYamlError(
          this.source,
          "expected ':' after key in flow mapping in YAML frontmatter.",
        );
      }
      this.pos += 1;
      this.skipSpaceAndComments();
      const next = this.text[this.pos];
      const value = next === "," || next === "}" ? null : this.parseValue();
      if (map.has(key)) {
        throw formatYamlError(
          this.source,
          `duplicate key "${key}" in flow mapping in YAML frontmatter.`,
        );
      }
      map.set(key, value);
      this.skipSpaceAndComments();
      const ch = this.text[this.pos];
      if (ch === "}") {
        this.pos += 1;
        return map;
      }
      if (ch !== ",") {
        throw formatYamlError(
          this.source,
          "expected ',' or '}' in flow mapping in YAML frontmatter.",
        );
      }
      this.pos += 1;
      this.skipSpaceAndComments();
      if (this.text[this.pos] === "}") {
        this.pos += 1;
        return map;
      }
    }
    throw formatYamlError(
      this.source,
      "unclosed '{' flow mapping in YAML frontmatter.",
    );
  }

  private parseFlowKey(): string {
    this.skipSpaceAndComments();
    const ch = this.text[this.pos];
    if (ch === '"') {
      const decoded = decodeDoubleQuotedContent(
        this.text,
        this.pos + 1,
        this.source,
      );
      this.pos = decoded.endPos;
      return decoded.value;
    }
    if (ch === "'") {
      const decoded = decodeSingleQuotedContent(
        this.text,
        this.pos + 1,
        this.source,
      );
      this.pos = decoded.endPos;
      return decoded.value;
    }
    const start = this.pos;
    while (this.pos < this.text.length) {
      const c = this.text[this.pos];
      if (
        c === ":" ||
        c === "," ||
        c === "{" ||
        c === "}" ||
        c === "[" ||
        c === "]" ||
        c === "\n"
      ) {
        break;
      }
      this.pos += 1;
    }
    const key = this.text.slice(start, this.pos).trim();
    if (key.length === 0) {
      throw formatYamlError(
        this.source,
        "empty key in flow mapping in YAML frontmatter.",
      );
    }
    return key;
  }

  private parseFlowPlainScalar(): YamlValue {
    const start = this.pos;
    while (this.pos < this.text.length) {
      const c = this.text[this.pos];
      if (c === "," || c === "]" || c === "}" || c === "[" || c === "{") break;
      if (c === ":") {
        const next = this.text[this.pos + 1];
        if (
          next === undefined ||
          next === " " ||
          next === "\t" ||
          next === "\n" ||
          next === "," ||
          next === "]" ||
          next === "}"
        ) {
          throw formatYamlError(
            this.source,
            "unexpected ':' inside flow plain scalar in YAML frontmatter.",
          );
        }
      }
      if (c === "#") {
        const prev = this.pos > start ? this.text[this.pos - 1] : undefined;
        if (prev === " " || prev === "\t" || prev === "\n") break;
      }
      this.pos += 1;
    }
    return classifyPlainScalar(this.text.slice(start, this.pos).trim());
  }
}

function isFlowBalanced(text: string): boolean {
  const stack: string[] = [];
  let pos = 0;
  while (pos < text.length) {
    const ch = text[pos];
    if (ch === '"') {
      const end = findDoubleQuotedEnd(text, pos + 1);
      if (end === undefined) return false;
      pos = end;
      continue;
    }
    if (ch === "'") {
      const end = findSingleQuotedEnd(text, pos + 1);
      if (end === undefined) return false;
      pos = end;
      continue;
    }
    if (ch === "#") {
      const prev = pos > 0 ? text[pos - 1] : undefined;
      if (
        prev === undefined ||
        prev === " " ||
        prev === "\t" ||
        prev === "\n"
      ) {
        while (pos < text.length && text[pos] !== "\n") pos += 1;
        continue;
      }
    }
    if (ch === "[" || ch === "{") {
      stack.push(ch);
    } else if (ch === "]" || ch === "}") {
      const top = stack.pop();
      if ((ch === "]" && top !== "[") || (ch === "}" && top !== "{")) {
        return true;
      }
      if (stack.length === 0) return true;
    }
    pos += 1;
  }
  return stack.length === 0;
}

function parseFlowCollectionLines(
  lines: readonly string[],
  startIndex: number,
  parentIndent: number,
  initialRest: string,
  source: string,
): { value: YamlValue; nextIndex: number } {
  let combined = initialRest;
  let index = startIndex;

  while (!isFlowBalanced(combined)) {
    index += 1;
    const nextLine = lines[index];
    if (nextLine === undefined) break;
    const indent = measureIndent(nextLine, source, index + 1);
    const trimmed = nextLine.slice(indent);
    if (
      trimmed.length > 0 &&
      indent <= parentIndent &&
      !trimmed.startsWith("]") &&
      !trimmed.startsWith("}")
    ) {
      break;
    }
    combined += `\n${nextLine}`;
  }

  const value = new FlowParser(combined, source).parseRoot();
  return { value, nextIndex: index + 1 };
}

function parseQuotedKeyAndRest(
  content: string,
  quoteChar: '"' | "'",
  source: string,
): { key: string; rest: string } | null {
  const end =
    quoteChar === '"'
      ? findDoubleQuotedEnd(content, 1)
      : findSingleQuotedEnd(content, 1);
  if (end === undefined) return null;
  const decoded =
    quoteChar === '"'
      ? decodeDoubleQuotedContent(content, 1, source)
      : decodeSingleQuotedContent(content, 1, source);
  let pos = decoded.endPos;
  while (
    pos < content.length &&
    (content[pos] === " " || content[pos] === "\t")
  ) {
    pos += 1;
  }
  if (content[pos] !== ":") return null;
  const afterColon = content[pos + 1];
  if (afterColon !== undefined && afterColon !== " " && afterColon !== "\t") {
    return null;
  }
  return {
    key: decoded.value,
    rest: content.slice(pos + 1).replace(/^[ \t]+/u, ""),
  };
}

function parseMappingKeyAndRest(
  content: string,
  source: string,
  lineNumber: number,
): { key: string; rest: string } | null {
  if (content.startsWith('"')) {
    return parseQuotedKeyAndRest(content, '"', source);
  }
  if (content.startsWith("'")) {
    return parseQuotedKeyAndRest(content, "'", source);
  }

  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i];
    if (ch === "#") {
      const prev = i > 0 ? content[i - 1] : undefined;
      if (prev === " " || prev === "\t") return null;
    }
    if (ch === ":") {
      const next = content[i + 1];
      if (next === undefined || next === " " || next === "\t") {
        const key = content.slice(0, i).trim();
        if (key.length === 0) {
          throw formatYamlError(
            source,
            `missing mapping key before ':' (line ${lineNumber}).`,
          );
        }
        if (/^[&*!%@`,[\]{}?-]/u.test(key)) {
          throw formatYamlError(
            source,
            `unsupported YAML mapping key "${key}" (line ${lineNumber}).`,
          );
        }
        return { key, rest: content.slice(i + 1).replace(/^[ \t]+/u, "") };
      }
    }
  }
  return null;
}

function skipBlanksAndComments(
  lines: readonly string[],
  startIndex: number,
  source: string,
): number {
  let index = startIndex;
  while (index < lines.length) {
    const line = lines[index];
    if (line === undefined) break;
    const indent = measureIndent(line, source, index + 1);
    if (!isBlankOrComment(line.slice(indent))) break;
    index += 1;
  }
  return index;
}

function parseInlineOrBlockValue(
  lines: readonly string[],
  lineIndex: number,
  parentIndent: number,
  rest: string,
  source: string,
): { value: YamlValue; nextIndex: number } {
  if (isBlankOrComment(rest)) {
    const nextIndex = skipBlanksAndComments(lines, lineIndex + 1, source);
    const nextLine = lines[nextIndex];
    if (nextLine === undefined) return { value: null, nextIndex };
    const nextIndent = measureIndent(nextLine, source, nextIndex + 1);
    const nextTrimmed = nextLine.slice(nextIndent);
    if (nextIndent === parentIndent && isBlockSequenceIndicator(nextTrimmed)) {
      return parseBlockSequence(lines, nextIndex, nextIndent, source);
    }
    if (nextIndent <= parentIndent) return { value: null, nextIndex };
    return parseBlockNode(lines, nextIndex, parentIndent, nextIndent, source);
  }

  if (rest.startsWith("|") || rest.startsWith(">")) {
    return parseBlockScalar(lines, lineIndex, parentIndent, rest, source);
  }
  if (rest.startsWith('"') || rest.startsWith("'")) {
    return parseQuotedScalarLines(lines, lineIndex, parentIndent, rest, source);
  }
  if (rest.startsWith("[") || rest.startsWith("{")) {
    return parseFlowCollectionLines(
      lines,
      lineIndex,
      parentIndent,
      rest,
      source,
    );
  }
  if (
    /^[&*!%@`,\]}]/u.test(rest) ||
    isBlockSequenceIndicator(rest) ||
    rest === "?" ||
    rest.startsWith("? ") ||
    rest === ":" ||
    rest.startsWith(": ")
  ) {
    throw formatYamlError(
      source,
      `unsupported or malformed YAML value (line ${lineIndex + 1}).`,
    );
  }
  return parsePlainScalarLines(lines, lineIndex, parentIndent, rest, source);
}

function parseBlockNode(
  lines: readonly string[],
  startIndex: number,
  parentIndent: number,
  nodeIndent: number,
  source: string,
): { value: YamlValue; nextIndex: number } {
  const line = lines[startIndex];
  if (line === undefined) return { value: null, nextIndex: startIndex };
  const trimmed = line.slice(nodeIndent);
  if (isBlockSequenceIndicator(trimmed)) {
    return parseBlockSequence(lines, startIndex, nodeIndent, source);
  }
  if (parseMappingKeyAndRest(trimmed, source, startIndex + 1) !== null) {
    return parseBlockMapping(lines, startIndex, nodeIndent, source);
  }
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    return parseQuotedScalarLines(
      lines,
      startIndex,
      parentIndent,
      trimmed,
      source,
    );
  }
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    return parseFlowCollectionLines(
      lines,
      startIndex,
      parentIndent,
      trimmed,
      source,
    );
  }
  if (trimmed.startsWith("|") || trimmed.startsWith(">")) {
    throw formatYamlError(
      source,
      `block scalar indicator must appear on the mapping key line (line ${startIndex + 1}).`,
    );
  }
  return parsePlainScalarLines(
    lines,
    startIndex,
    parentIndent,
    trimmed,
    source,
  );
}

function parseBlockSequence(
  lines: readonly string[],
  startIndex: number,
  seqIndent: number,
  source: string,
): { value: readonly YamlValue[]; nextIndex: number } {
  const items: YamlValue[] = [];
  let index = startIndex;

  while (index < lines.length) {
    index = skipBlanksAndComments(lines, index, source);
    const line = lines[index];
    if (line === undefined) break;
    const indent = measureIndent(line, source, index + 1);
    if (indent < seqIndent) break;
    if (indent > seqIndent) {
      throw formatYamlError(
        source,
        `unexpected indentation in YAML sequence (line ${index + 1}).`,
      );
    }
    const trimmed = line.slice(indent);
    if (!isBlockSequenceIndicator(trimmed)) break;

    const afterDash = trimmed.slice(1);
    const rest = afterDash.replace(/^[ \t]+/u, "");
    if (isBlankOrComment(rest)) {
      const nextIndex = skipBlanksAndComments(lines, index + 1, source);
      const nextLine = lines[nextIndex];
      if (nextLine === undefined) {
        items.push(null);
        index = nextIndex;
        continue;
      }
      const nextIndent = measureIndent(nextLine, source, nextIndex + 1);
      if (nextIndent <= seqIndent) {
        items.push(null);
        index = nextIndex;
        continue;
      }
      const nested = parseBlockNode(
        lines,
        nextIndex,
        seqIndent,
        nextIndent,
        source,
      );
      items.push(nested.value);
      index = nested.nextIndex;
      continue;
    }

    const itemIndent = seqIndent + 1 + (afterDash.length - rest.length);
    const compactMapping = parseMappingKeyAndRest(rest, source, index + 1);
    if (compactMapping !== null) {
      const map = new Map<string, YamlValue>();
      const firstVal = parseInlineOrBlockValue(
        lines,
        index,
        itemIndent,
        compactMapping.rest,
        source,
      );
      map.set(compactMapping.key, firstVal.value);
      let nextIndex = skipBlanksAndComments(lines, firstVal.nextIndex, source);
      const nextLine = lines[nextIndex];
      if (nextLine !== undefined) {
        const nextIndent = measureIndent(nextLine, source, nextIndex + 1);
        if (nextIndent > itemIndent) {
          throw formatYamlError(
            source,
            `unexpected indentation in YAML mapping (line ${nextIndex + 1}).`,
          );
        }
        if (nextIndent === itemIndent) {
          const restMap = parseBlockMapping(
            lines,
            nextIndex,
            itemIndent,
            source,
          );
          for (const [key, value] of restMap.value) {
            if (map.has(key)) {
              throw formatYamlError(
                source,
                `duplicate key "${key}" in YAML mapping.`,
              );
            }
            map.set(key, value);
          }
          nextIndex = restMap.nextIndex;
        }
      }
      items.push(map);
      index = nextIndex;
      continue;
    }

    const parsed = parseInlineOrBlockValue(
      lines,
      index,
      seqIndent,
      rest,
      source,
    );
    items.push(parsed.value);
    index = parsed.nextIndex;
  }

  return { value: items, nextIndex: index };
}

function parseBlockMapping(
  lines: readonly string[],
  startIndex: number,
  mappingIndent: number,
  source: string,
): { value: ReadonlyMap<string, YamlValue>; nextIndex: number } {
  const map = new Map<string, YamlValue>();
  let index = startIndex;

  while (index < lines.length) {
    index = skipBlanksAndComments(lines, index, source);
    const line = lines[index];
    if (line === undefined) break;
    const indent = measureIndent(line, source, index + 1);
    if (indent < mappingIndent) break;
    if (indent > mappingIndent) {
      throw formatYamlError(
        source,
        `unexpected indentation in YAML mapping (line ${index + 1}).`,
      );
    }
    const trimmed = line.slice(indent);
    const entry = parseMappingKeyAndRest(trimmed, source, index + 1);
    if (entry === null) {
      throw formatYamlError(
        source,
        `expected a YAML mapping entry (line ${index + 1}).`,
      );
    }
    if (map.has(entry.key)) {
      throw formatYamlError(
        source,
        `duplicate key "${entry.key}" in YAML frontmatter (line ${index + 1}).`,
      );
    }

    const parsed = parseInlineOrBlockValue(
      lines,
      index,
      mappingIndent,
      entry.rest,
      source,
    );
    map.set(entry.key, parsed.value);
    index = parsed.nextIndex;
  }

  return { value: map, nextIndex: index };
}

export function parseYamlFrontmatterDocument(
  rawContent: string,
  source: string,
): ParsedFrontmatterDocument {
  const normalized = rawContent.replaceAll("\r\n", "\n");
  if (normalized.includes("\r")) {
    throw formatYamlError(
      source,
      "bare carriage return line endings are not supported.",
    );
  }
  const allLines = normalized.split("\n");
  if (allLines[0] === undefined || !/^---[ \t]*$/u.test(allLines[0])) {
    throw formatYamlError(
      source,
      "missing opening YAML frontmatter delimiter ('---').",
    );
  }
  let closingIndex = -1;
  for (let i = 1; i < allLines.length; i += 1) {
    const line = allLines[i];
    if (line !== undefined && /^---[ \t]*$/u.test(line)) {
      closingIndex = i;
      break;
    }
  }
  if (closingIndex === -1) {
    throw formatYamlError(
      source,
      "missing closing YAML frontmatter delimiter ('---').",
    );
  }

  const frontmatterLines = allLines.slice(1, closingIndex);
  const firstContent = skipBlanksAndComments(frontmatterLines, 0, source);
  const firstLine = frontmatterLines[firstContent];
  if (firstLine === undefined) {
    throw formatYamlError(
      source,
      "YAML frontmatter must be a non-empty mapping.",
    );
  }
  const firstIndent = measureIndent(firstLine, source, firstContent + 1);
  if (firstIndent !== 0) {
    throw formatYamlError(
      source,
      `top-level YAML frontmatter must not be indented (line ${firstContent + 1}).`,
    );
  }
  const firstTrimmed = firstLine.slice(firstIndent);
  if (
    isBlockSequenceIndicator(firstTrimmed) ||
    firstTrimmed.startsWith("[") ||
    firstTrimmed.startsWith("{")
  ) {
    throw formatYamlError(source, "YAML frontmatter must be a block mapping.");
  }
  const parsed = parseBlockMapping(frontmatterLines, firstContent, 0, source);
  const trailing = skipBlanksAndComments(
    frontmatterLines,
    parsed.nextIndex,
    source,
  );
  if (trailing < frontmatterLines.length) {
    throw formatYamlError(
      source,
      `unexpected trailing YAML frontmatter content (line ${trailing + 1}).`,
    );
  }

  return {
    fields: parsed.value,
    body: allLines.slice(closingIndex + 1).join("\n"),
  };
}
