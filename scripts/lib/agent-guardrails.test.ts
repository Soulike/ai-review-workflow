import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { prepareAgentGuardrails } from "./agent-guardrails.ts";

test("writes safeoutputs-only preToolUse hook config and cleans workspace agent directories without touching consumer checkout", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-guardrails-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const workspaceRoot = path.join(root, "workspace");
  const consumerRepo = path.join(workspaceRoot, "consumer");
  const hookConfigPath = path.join(
    root,
    "home",
    ".copilot",
    "hooks",
    "ai-review-guardrails.json",
  );
  const hookScriptPath = path.join(
    root,
    "workflow's scripts",
    "subagent-guard-hook.ts",
  );

  await mkdir(path.join(consumerRepo, ".github", "agents"), {
    recursive: true,
  });
  await mkdir(path.join(consumerRepo, ".claude", "agents"), {
    recursive: true,
  });
  await mkdir(path.join(workspaceRoot, ".github", "agents"), {
    recursive: true,
  });
  await mkdir(path.join(workspaceRoot, ".github", "workflows"), {
    recursive: true,
  });
  await mkdir(path.join(workspaceRoot, ".claude", "agents"), {
    recursive: true,
  });

  await writeFile(
    path.join(workspaceRoot, ".github", "agents", "coder.agent.md"),
    "unrelated workspace github agent",
  );
  await writeFile(
    path.join(workspaceRoot, ".github", "workflows", "ci.yml"),
    "keep me",
  );
  await writeFile(
    path.join(workspaceRoot, ".claude", "agents", "helper.md"),
    "unrelated workspace claude agent",
  );
  await writeFile(
    path.join(consumerRepo, ".github", "agents", "coder.agent.md"),
    "consumer checkout must stay untouched",
  );
  await writeFile(
    path.join(consumerRepo, ".claude", "agents", "helper.md"),
    "consumer claude dir must stay untouched",
  );

  const result = await prepareAgentGuardrails(consumerRepo, {
    hookConfigPath,
    hookScriptPath,
    workspaceRoot,
  });

  assert.equal(result.hookConfigPath, hookConfigPath);
  assert.equal(result.cleanedAgentDirs.length, 2);

  const hookConfig: unknown = JSON.parse(
    await readFile(hookConfigPath, "utf8"),
  );
  const expectedHookScriptArg = path.join(
    root,
    "workflow'\\''s scripts",
    "subagent-guard-hook.ts",
  );
  assert.deepEqual(hookConfig, {
    version: 1,
    hooks: {
      preToolUse: [
        {
          type: "command",
          bash: `"\${GH_AW_NODE_BIN:-node}" '${expectedHookScriptArg}'`,
          matcher: "safeoutputs[-/_].*",
        },
      ],
    },
  });

  await assert.rejects(readdir(path.join(workspaceRoot, ".github", "agents")), {
    code: "ENOENT",
  });
  await assert.rejects(readdir(path.join(workspaceRoot, ".claude", "agents")), {
    code: "ENOENT",
  });
  assert.equal(
    await readFile(
      path.join(workspaceRoot, ".github", "workflows", "ci.yml"),
      "utf8",
    ),
    "keep me",
  );
  assert.equal(
    await readFile(
      path.join(consumerRepo, ".github", "agents", "coder.agent.md"),
      "utf8",
    ),
    "consumer checkout must stay untouched",
  );
  assert.equal(
    await readFile(
      path.join(consumerRepo, ".claude", "agents", "helper.md"),
      "utf8",
    ),
    "consumer claude dir must stay untouched",
  );
});

test("refuses workspace cleanup and skips hook write when workspace-root resolves to or inside the consumer checkout", async (t) => {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "agent-guardrails-workspace-"),
  );
  t.after(() => rm(root, { recursive: true, force: true }));

  const consumerRepo = path.join(root, "consumer");
  const consumerSymlink = path.join(root, "consumer-link");
  const hookConfigPath = path.join(root, "hooks", "ai-review-guardrails.json");

  await mkdir(path.join(consumerRepo, ".github", "agents"), {
    recursive: true,
  });
  await writeFile(
    path.join(consumerRepo, ".github", "agents", "keep.agent.md"),
    "must not be deleted",
  );
  await symlink(consumerRepo, consumerSymlink);

  const consumerNested = path.join(consumerRepo, "nested-workspace");
  await mkdir(consumerNested, { recursive: true });

  for (const dangerousWorkspace of [
    consumerRepo,
    consumerSymlink,
    consumerNested,
  ]) {
    await assert.rejects(
      prepareAgentGuardrails(consumerRepo, {
        hookConfigPath,
        workspaceRoot: dangerousWorkspace,
      }),
      /workspace-root must not resolve to or inside the consumer repository checkout/u,
    );
  }

  assert.equal(
    await readFile(
      path.join(consumerRepo, ".github", "agents", "keep.agent.md"),
      "utf8",
    ),
    "must not be deleted",
  );
  await assert.rejects(readFile(hookConfigPath, "utf8"), { code: "ENOENT" });
});

test("explicit App consumer-workspace mode cleans only workspace agent slots while preserving base governance", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-root-consumer-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const hookConfigPath = path.join(root, "hooks", "guard.json");
  await mkdir(path.join(root, ".github", "agents"), { recursive: true });
  await mkdir(path.join(root, ".claude", "agents"), { recursive: true });
  await writeFile(
    path.join(root, ".github", "agents", "candidate.md"),
    "candidate",
  );
  await writeFile(
    path.join(root, ".claude", "agents", "candidate.md"),
    "candidate",
  );
  await writeFile(path.join(root, "AGENTS.md"), "base governance");
  await prepareAgentGuardrails(root, {
    hookConfigPath,
    workspaceRoot: root,
    consumerWorkspace: true,
  });
  await assert.rejects(
    readFile(path.join(root, ".github", "agents", "candidate.md")),
    { code: "ENOENT" },
  );
  await assert.rejects(
    readFile(path.join(root, ".claude", "agents", "candidate.md")),
    { code: "ENOENT" },
  );
  assert.equal(
    await readFile(path.join(root, "AGENTS.md"), "utf8"),
    "base governance",
  );
  assert.match(await readFile(hookConfigPath, "utf8"), /preToolUse/u);
});
