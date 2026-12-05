export type PreToolUseDecision =
  | { readonly decision: "allow" }
  | { readonly decision: "deny"; readonly reason: string };

export const HOOK_TOOL_MATCHER = "safeoutputs[-/_].*";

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

function parsePreToolUseEvent(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (cause) {
    throw new Error("Malformed JSON in preToolUse hook event.", { cause });
  }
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

export function evaluatePreToolUse(rawEventJson: string): PreToolUseDecision {
  const parsed = parsePreToolUseEvent(rawEventJson);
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
      reason: `Subagents may not call "${toolName}". Return your findings to the reviewer for independent verification and publication.`,
    };
  }

  return { decision: "allow" };
}
