import { lstat, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isWithin } from "./review-settings.ts";
import { HOOK_TOOL_MATCHER } from "./subagent-guard.ts";

export type AgentGuardrailsOptions = {
  readonly hookConfigPath: string;
  readonly hookScriptPath?: string;
  readonly workspaceRoot?: string;
};

export type PreparedAgentGuardrails = {
  readonly hookConfigPath: string;
  readonly cleanedAgentDirs: readonly string[];
};

export const DEFAULT_HOOK_SCRIPT_PATH = fileURLToPath(
  new URL("../subagent-guard-hook.ts", import.meta.url),
);

function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function isEnoent(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export async function validateWorkspaceCleanupTargets(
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

export async function prepareAgentGuardrails(
  repositoryRoot: string,
  options: AgentGuardrailsOptions,
): Promise<PreparedAgentGuardrails> {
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
    hookConfigPath: options.hookConfigPath,
    cleanedAgentDirs: cleanupTargets,
  };
}
