import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { prepareSpecialists } from "./lib/reviewers.ts";

const hookScript = fileURLToPath(
  new URL("./specialist-guard-hook.ts", import.meta.url),
);

function runHook(manifestPath: string | undefined, stdin: string) {
  const args =
    manifestPath === undefined ? [hookScript] : [hookScript, manifestPath];
  return spawnSync(process.execPath, args, {
    encoding: "utf8",
    input: stdin,
    env: {},
  });
}

function parseDenyDecision(stdout: string): {
  permissionDecision: string;
  permissionDecisionReason: string;
} {
  const parsed: unknown = JSON.parse(stdout);
  assert(
    typeof parsed === "object" && parsed !== null && !Array.isArray(parsed),
  );
  assert(
    "permissionDecision" in parsed &&
      typeof parsed.permissionDecision === "string",
  );
  assert(
    "permissionDecisionReason" in parsed &&
      typeof parsed.permissionDecisionReason === "string",
  );
  return {
    permissionDecision: parsed.permissionDecision,
    permissionDecisionReason: parsed.permissionDecisionReason,
  };
}

test("allows main reviewer tool calls including safeoutputs and specialist dispatch", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "guard-hook-main-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const manifestPath = path.join(root, "active-reviewers.json");
  await writeFile(
    manifestPath,
    JSON.stringify({
      version: 1,
      reviewers: ["correctness-and-design", "security"],
    }),
  );

  for (const event of [
    {
      toolName: "safeoutputs-record_review_verdict",
      toolArgs: { verdict: "approved" },
    },
    {
      toolName: "task",
      agentId: "",
      parentAgentId: null,
      toolArgs: { agent_type: "security", prompt: "Inspect auth changes." },
    },
  ]) {
    const result = runHook(manifestPath, JSON.stringify(event));
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "");
  }
});

test("denies direct and nested subagents calling safeoutputs tools", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "guard-hook-safeoutputs-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const manifestPath = path.join(root, "active-reviewers.json");
  await writeFile(
    manifestPath,
    JSON.stringify({ version: 1, reviewers: ["security"] }),
  );

  for (const event of [
    {
      agentId: "agent-direct-1",
      toolName: "safeoutputs-submit_pull_request_review",
      toolArgs: { event: "COMMENT", body: "Unauthorized" },
    },
    {
      parentAgentId: "agent-parent-1",
      toolName: "safeoutputs-create_pull_request_review_comment",
      toolArgs: { path: "a.ts", line: 1, body: "Nested unauthorized" },
    },
    {
      parent_agent_id: "agent-parent-2",
      tool_name: "safeoutputs/record_review_verdict",
      tool_input: { verdict: "approved" },
    },
    {
      agent_type: "security",
      toolName: "safeoutputs_publish",
      toolArgs: {},
    },
  ]) {
    const result = runHook(manifestPath, JSON.stringify(event));
    assert.equal(result.status, 0, result.stderr);
    const decision = parseDenyDecision(result.stdout);
    assert.equal(decision.permissionDecision, "deny");
    assert.match(decision.permissionDecisionReason, /main reviewer/iu);
  }
});

test("denies subagent task calls targeting active specialists while allowing helper subagents and other tools", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "guard-hook-task-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const manifestPath = path.join(root, "active-reviewers.json");
  await writeFile(
    manifestPath,
    JSON.stringify({
      version: 1,
      reviewers: ["correctness-and-design", "security"],
    }),
  );

  // Denied: object toolArgs, JSON-encoded string toolArgs, tool_input with camelCase/case-variation
  for (const event of [
    {
      agentId: "agent-1",
      toolName: "task",
      toolArgs: { agent_type: "security", prompt: "Self recursion" },
    },
    {
      agent_id: "agent-2",
      toolName: "task",
      toolArgs: JSON.stringify({
        agent_type: "correctness-and-design",
        prompt: "Peer dispatch",
      }),
    },
    {
      parentAgentId: "agent-3",
      tool_name: "task",
      tool_input: { agentType: "SECURITY", prompt: "Case variation" },
    },
  ]) {
    const result = runHook(manifestPath, JSON.stringify(event));
    assert.equal(result.status, 0, result.stderr);
    const decision = parseDenyDecision(result.stdout);
    assert.equal(decision.permissionDecision, "deny");
    assert.match(decision.permissionDecisionReason, /specialist/iu);
  }

  // Allowed: helper subagents (object and JSON-string args) and non-safeoutputs MCP tools
  for (const event of [
    {
      agentId: "agent-1",
      toolName: "task",
      toolArgs: { agent_type: "explore", prompt: "Find callers" },
    },
    {
      parentAgentId: "agent-1",
      toolName: "task",
      toolArgs: JSON.stringify({
        agent_type: "general-purpose",
        prompt: "Analyze parser",
      }),
    },
    {
      agentId: "agent-1",
      toolName: "github-get_pull_request",
      toolArgs: { pullNumber: 42 },
    },
  ]) {
    const result = runHook(manifestPath, JSON.stringify(event));
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "");
  }
});

test("exits non-zero fail-closed on malformed stdin, missing or invalid manifest, and invalid subagent task args", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "guard-hook-failclosed-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const validManifest = path.join(root, "valid.json");
  const badJsonManifest = path.join(root, "bad.json");
  const emptyListManifest = path.join(root, "empty.json");
  await writeFile(
    validManifest,
    JSON.stringify({ version: 1, reviewers: ["security"] }),
  );
  await writeFile(badJsonManifest, "{invalid");
  await writeFile(
    emptyListManifest,
    JSON.stringify({ version: 1, reviewers: [] }),
  );

  // Missing arg / missing file / corrupt manifest / empty reviewers manifest
  const validMainEvent = JSON.stringify({
    toolName: "github-get_pull_request",
    toolArgs: {},
  });
  const manifestCases: ReadonlyArray<readonly [string | undefined, RegExp]> = [
    [undefined, /manifest path argument is required/u],
    [path.join(root, "missing.json"), /ENOENT/u],
    [badJsonManifest, /active reviewers manifest/iu],
    [emptyListManifest, /non-empty reviewers array/iu],
  ];
  for (const [manifestPath, expectedStderr] of manifestCases) {
    const result = runHook(manifestPath, validMainEvent);
    assert.equal(
      result.status,
      1,
      `expected fail-closed for ${String(manifestPath)}`,
    );
    assert.equal(result.stdout, "");
    assert.match(result.stderr, expectedStderr);
  }

  // Malformed stdin payloads
  const stdinCases: ReadonlyArray<readonly [string, RegExp]> = [
    ["", /Malformed JSON/u],
    ["{broken", /Malformed JSON/u],
    ["[]", /must be a JSON object/u],
    ["null", /must be a JSON object/u],
    ["{}", /missing a non-empty toolName/u],
  ];
  for (const [stdin, expectedStderr] of stdinCases) {
    const result = runHook(validManifest, stdin);
    assert.equal(result.status, 1, `expected fail-closed for stdin=${stdin}`);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, expectedStderr);
  }

  // Subagent calling task with missing/unparseable/invalid agent_type
  const invalidTaskCases: ReadonlyArray<
    readonly [Record<string, unknown>, RegExp]
  > = [
    [{ agentId: "a1", toolName: "task" }, /missing toolArgs/u],
    [
      { agentId: "a1", toolName: "task", toolArgs: "{not-json" },
      /Malformed JSON/u,
    ],
    [
      { agentId: "a1", toolName: "task", toolArgs: "[]" },
      /must be a JSON object/u,
    ],
    [
      { agentId: "a1", toolName: "task", toolArgs: {} },
      /must include agent_type/u,
    ],
    [
      { agentId: "a1", toolName: "task", toolArgs: { agent_type: "   " } },
      /agent_type must be a non-empty string/u,
    ],
    [
      { agentId: "a1", toolName: "task", toolArgs: { agent_type: 123 } },
      /agent_type must be a non-empty string/u,
    ],
    [
      {
        agentId: "a1",
        toolName: "task",
        toolArgs: { agent_type: "explore", agentType: "security" },
      },
      /conflicting agent_type and agentType/u,
    ],
  ];
  for (const [event, expectedStderr] of invalidTaskCases) {
    const result = runHook(validManifest, JSON.stringify(event));
    assert.equal(
      result.status,
      1,
      `expected fail-closed for ${JSON.stringify(event)}`,
    );
    assert.equal(result.stdout, "");
    assert.match(result.stderr, expectedStderr);
  }
});

test("generated hook config bash command executes reliably with special characters in paths", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "guard-hook-e2e-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const builtinDir = path.join(root, "builtin");
  const consumerRepo = path.join(root, "consumer");
  const trickyDir = path.join(root, "dir with spaces & 'quotes'");
  const hookConfigPath = path.join(root, "hooks", "ai-review-guardrails.json");
  await mkdir(builtinDir, { recursive: true });
  await mkdir(consumerRepo, { recursive: true });
  await writeFile(
    path.join(builtinDir, "security.agent.md"),
    "---\ndescription: Security review.\n---\nCheck security.\n",
  );

  await prepareSpecialists(consumerRepo, {
    builtinReviewersDir: builtinDir,
    reviewersPath: undefined,
    disabledReviewers: undefined,
    stagingAgentsDir: path.join(trickyDir, "agents"),
    activeReviewersManifestPath: path.join(trickyDir, "active-reviewers.json"),
    hookConfigPath,
    hookScriptPath: hookScript,
  });

  const config: unknown = JSON.parse(await readFile(hookConfigPath, "utf8"));
  assert(
    typeof config === "object" &&
      config !== null &&
      "hooks" in config &&
      typeof config.hooks === "object" &&
      config.hooks !== null &&
      "preToolUse" in config.hooks &&
      Array.isArray(config.hooks.preToolUse),
  );
  const firstEntry: unknown = config.hooks.preToolUse[0];
  assert(
    typeof firstEntry === "object" &&
      firstEntry !== null &&
      "bash" in firstEntry &&
      typeof firstEntry.bash === "string",
  );

  const result = spawnSync("bash", ["-c", firstEntry.bash], {
    encoding: "utf8",
    input: JSON.stringify({
      agentId: "spec-1",
      toolName: "task",
      toolArgs: { agent_type: "security" },
    }),
    env: {
      PATH: process.env.PATH ?? "",
      GH_AW_NODE_BIN: process.execPath,
    },
  });
  assert.equal(result.status, 0, result.stderr);
  const decision = parseDenyDecision(result.stdout);
  assert.equal(decision.permissionDecision, "deny");
});
