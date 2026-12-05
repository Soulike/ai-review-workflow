import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { prepareChecklists } from "./lib/checklists.ts";

const hookScript = fileURLToPath(
  new URL("./subagent-guard-hook.ts", import.meta.url),
);

function runHook(stdin: string) {
  return spawnSync(process.execPath, [hookScript], {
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

test("allows primary reviewer tool calls including safeoutputs and helper subagents", () => {
  for (const event of [
    {
      toolName: "safeoutputs-record_review_verdict",
      toolArgs: { verdict: "approved" },
    },
    {
      toolName: "safeoutputs-submit_pull_request_review",
      agentId: "",
      parentAgentId: null,
      toolArgs: { event: "COMMENT", body: "Looks good." },
    },
    {
      toolName: "task",
      toolArgs: { agent_type: "explore", prompt: "Trace callers." },
    },
  ]) {
    const result = runHook(JSON.stringify(event));
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "");
  }
});

test("denies direct and nested subagents calling safeoutputs tools", () => {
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
      agent_type: "explore",
      toolName: "SAFEOUTPUTS_publish",
      toolArgs: {},
    },
  ]) {
    const result = runHook(JSON.stringify(event));
    assert.equal(result.status, 0, result.stderr);
    const decision = parseDenyDecision(result.stdout);
    assert.equal(decision.permissionDecision, "deny");
    assert.match(decision.permissionDecisionReason, /reviewer/iu);
  }
});

test("allows subagents calling non-safeoutputs tools", () => {
  for (const event of [
    {
      agentId: "agent-1",
      toolName: "task",
      toolArgs: { agent_type: "explore", prompt: "Find callers" },
    },
    {
      parentAgentId: "agent-1",
      toolName: "github-get_pull_request",
      toolArgs: { pullNumber: 42 },
    },
  ]) {
    const result = runHook(JSON.stringify(event));
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "");
  }
});

test("exits non-zero fail-closed on malformed or conflicting stdin payloads", () => {
  const stdinCases: ReadonlyArray<readonly [string, RegExp]> = [
    ["", /Malformed JSON/u],
    ["{broken", /Malformed JSON/u],
    ["[]", /must be a JSON object/u],
    ["null", /must be a JSON object/u],
    ["{}", /missing a non-empty toolName/u],
    [
      JSON.stringify({
        toolName: "github-get_pull_request",
        tool_name: "safeoutputs-record_review_verdict",
      }),
      /conflicting toolName and tool_name/u,
    ],
  ];
  for (const [stdin, expectedStderr] of stdinCases) {
    const result = runHook(stdin);
    assert.equal(result.status, 1, `expected fail-closed for stdin=${stdin}`);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, expectedStderr);
  }
});

test("generated hook config bash command executes reliably with special characters in paths", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "subagent-guard-e2e-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const builtinDir = path.join(root, "builtin");
  const consumerRepo = path.join(root, "consumer");
  const trickyDir = path.join(root, "dir with spaces & 'quotes'");
  const linkedScriptsDir = path.join(trickyDir, "scripts");
  const trickyHookScript = path.join(
    linkedScriptsDir,
    "subagent-guard-hook.ts",
  );
  const hookConfigPath = path.join(root, "hooks", "ai-review-guardrails.json");
  await mkdir(builtinDir, { recursive: true });
  await mkdir(consumerRepo, { recursive: true });
  await mkdir(trickyDir, { recursive: true });
  await symlink(path.dirname(hookScript), linkedScriptsDir);
  await writeFile(
    path.join(builtinDir, "security.md"),
    "---\ndescription: Security review.\n---\nCheck security.\n",
  );

  await prepareChecklists(consumerRepo, {
    builtinChecklistsDir: builtinDir,
    checklistsPath: undefined,
    disabledChecklists: undefined,
    stagingChecklistsDir: path.join(trickyDir, "checklists"),
    checklistsIndexPath: path.join(trickyDir, "checklists-index.md"),
    hookConfigPath,
    hookScriptPath: trickyHookScript,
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
  assert.match(firstEntry.bash, /dir with spaces & '\\''quotes'\\''/u);

  const denied = spawnSync("bash", ["-c", firstEntry.bash], {
    encoding: "utf8",
    input: JSON.stringify({
      agentId: "helper-1",
      toolName: "safeoutputs-record_review_verdict",
      toolArgs: { verdict: "approved" },
    }),
    env: {
      PATH: process.env.PATH ?? "",
      GH_AW_NODE_BIN: process.execPath,
    },
  });
  assert.equal(denied.status, 0, denied.stderr);
  assert.equal(parseDenyDecision(denied.stdout).permissionDecision, "deny");

  const allowed = spawnSync("bash", ["-c", firstEntry.bash], {
    encoding: "utf8",
    input: JSON.stringify({
      toolName: "safeoutputs-record_review_verdict",
      toolArgs: { verdict: "approved" },
    }),
    env: {
      PATH: process.env.PATH ?? "",
      GH_AW_NODE_BIN: process.execPath,
    },
  });
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.equal(allowed.stdout, "");
});
