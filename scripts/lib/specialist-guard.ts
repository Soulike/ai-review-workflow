export type PreToolUseDecision =
  | { readonly decision: "allow" }
  | { readonly decision: "deny"; readonly reason: string };

const SUBAGENT_IDENTITY_FIELDS = [
  "agentId",
  "agent_id",
  "parentAgentId",
  "parent_agent_id",
  "agentType",
  "agent_type",
] as const;

const SAFEOUTPUTS_TOOL_PATTERN = /^safeoutputs[-/_]/iu;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseJsonStrict(raw: string, label: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (cause) {
    throw new Error(`Malformed JSON in ${label}.`, { cause });
  }
}

export function parseActiveReviewersManifest(
  rawJson: string,
): ReadonlySet<string> {
  const parsed = parseJsonStrict(rawJson, "active reviewers manifest");
  if (!isRecord(parsed)) {
    throw new Error("Active reviewers manifest must be a JSON object.");
  }
  if (parsed.version !== 1) {
    throw new Error("Active reviewers manifest must declare version 1.");
  }
  if (!Array.isArray(parsed.reviewers) || parsed.reviewers.length === 0) {
    throw new Error(
      "Active reviewers manifest must contain a non-empty reviewers array.",
    );
  }
  const reviewers = new Set<string>();
  for (const entry of parsed.reviewers) {
    const id = readNonEmptyString(entry);
    if (id === undefined) {
      throw new Error(
        "Active reviewers manifest must contain only non-empty reviewer IDs.",
      );
    }
    reviewers.add(id.toLowerCase());
  }
  return reviewers;
}

function isSubagentEvent(event: Record<string, unknown>): boolean {
  for (const field of SUBAGENT_IDENTITY_FIELDS) {
    if (readNonEmptyString(event[field]) !== undefined) {
      return true;
    }
  }
  return false;
}

function readToolName(event: Record<string, unknown>): string {
  const camel = readNonEmptyString(event.toolName);
  const snake = readNonEmptyString(event.tool_name);
  if (camel !== undefined && snake !== undefined && camel !== snake) {
    throw new Error(
      "Hook event contains conflicting toolName and tool_name fields.",
    );
  }
  const toolName = camel ?? snake;
  if (toolName === undefined) {
    throw new Error("Hook event is missing a non-empty toolName.");
  }
  return toolName;
}

function readTaskAgentType(event: Record<string, unknown>): string {
  const rawArgs =
    event.toolArgs !== undefined ? event.toolArgs : event.tool_input;
  if (rawArgs === undefined) {
    throw new Error("Subagent task call is missing toolArgs/tool_input.");
  }
  const normalized =
    typeof rawArgs === "string"
      ? parseJsonStrict(rawArgs, "task toolArgs")
      : rawArgs;
  if (!isRecord(normalized)) {
    throw new Error("Subagent task toolArgs must be a JSON object.");
  }

  const hasSnake = normalized.agent_type !== undefined;
  const hasCamel = normalized.agentType !== undefined;
  if (!hasSnake && !hasCamel) {
    throw new Error("Subagent task toolArgs must include agent_type.");
  }

  const snake = readNonEmptyString(normalized.agent_type);
  if (hasSnake && snake === undefined) {
    throw new Error("Subagent task agent_type must be a non-empty string.");
  }

  const camel = readNonEmptyString(normalized.agentType);
  if (hasCamel && camel === undefined) {
    throw new Error("Subagent task agentType must be a non-empty string.");
  }

  if (snake !== undefined && camel !== undefined && snake !== camel) {
    throw new Error(
      "Subagent task toolArgs has conflicting agent_type and agentType values.",
    );
  }

  const targetAgentType = snake ?? camel;
  if (targetAgentType === undefined) {
    throw new Error("Subagent task toolArgs must include agent_type.");
  }
  return targetAgentType;
}

function matchesActiveReviewer(
  activeReviewers: ReadonlySet<string>,
  targetAgentType: string,
): boolean {
  const lowered = targetAgentType.toLowerCase();
  if (activeReviewers.has(lowered)) {
    return true;
  }
  for (const reviewer of activeReviewers) {
    if (reviewer.toLowerCase() === lowered) {
      return true;
    }
  }
  return false;
}

export function evaluatePreToolUse(
  rawEventJson: string,
  activeReviewers: ReadonlySet<string>,
): PreToolUseDecision {
  const parsed = parseJsonStrict(rawEventJson, "preToolUse hook event");
  if (!isRecord(parsed)) {
    throw new Error("preToolUse hook event must be a JSON object.");
  }

  const toolName = readToolName(parsed);
  if (!isSubagentEvent(parsed)) {
    return { decision: "allow" };
  }

  if (SAFEOUTPUTS_TOOL_PATTERN.test(toolName)) {
    return {
      decision: "deny",
      reason: `Subagents may not call "${toolName}". Return your structured findings to the main reviewer for independent verification and publication.`,
    };
  }

  if (toolName.toLowerCase() === "task") {
    const targetAgentType = readTaskAgentType(parsed);
    if (matchesActiveReviewer(activeReviewers, targetAgentType)) {
      return {
        decision: "deny",
        reason: `Subagents may not invoke active review specialist "${targetAgentType}" via task. Report out-of-scope leads to the main reviewer instead; helper subagents such as explore or general-purpose remain allowed.`,
      };
    }
  }

  return { decision: "allow" };
}
