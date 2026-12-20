import { lstat, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isWithin } from "./review-settings.ts";
import { HOOK_TOOL_MATCHER } from "./subagent-guard.ts";

export type AgentGuardrailsOptions = {
  readonly hookConfigPath: string;
  readonly hookScriptPath?: string;
  readonly workspaceRoot?: string;
  readonly consumerWorkspace?: boolean;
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

export type AgentGuardrailsPlan = {
  readonly hookConfigPath: string;
  readonly hookConfigJson: string;
  readonly cleanupTargets: readonly string[];
};

async function validateWorkspaceCleanupTargets(
  workspaceRoot: string,
  repositoryRoot: string,
  consumerWorkspace = false,
): Promise<readonly string[]> {
  const workspaceReal = await realpath(workspaceRoot);
  const consumerReal = await realpath(repositoryRoot);
  if (
    isWithin(consumerReal, workspaceReal) &&
    (!consumerWorkspace || workspaceReal !== consumerReal)
  ) {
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
      if (isWithin(target, consumerReal) && !consumerWorkspace) {
        throw new Error(
          `Refusing to clean "${folderName}/agents" because it contains the consumer checkout.`,
        );
      }
      targets.push(target);
      continue;
    }

    if (parentStats.isDirectory()) {
      const target = path.join(parentPath, "agents");
      if (isWithin(target, consumerReal) && !consumerWorkspace) {
        throw new Error(
          `Refusing to clean "${folderName}/agents" because it contains the consumer checkout.`,
        );
      }
      targets.push(target);
    }
  }
  return targets;
}

export async function planAgentGuardrails(
  repositoryRoot: string,
  options: AgentGuardrailsOptions,
): Promise<AgentGuardrailsPlan> {
  const cleanupTargets =
    options.workspaceRoot !== undefined
      ? await validateWorkspaceCleanupTargets(
          options.workspaceRoot,
          repositoryRoot,
          options.consumerWorkspace,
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
  return {
    hookConfigPath: options.hookConfigPath,
    hookConfigJson: `${JSON.stringify(hookConfig, null, 2)}\n`,
    cleanupTargets,
  };
}

export async function applyAgentGuardrails(
  plan: AgentGuardrailsPlan,
): Promise<PreparedAgentGuardrails> {
  await mkdir(path.dirname(plan.hookConfigPath), { recursive: true });
  await writeFile(plan.hookConfigPath, plan.hookConfigJson, "utf8");

  for (const target of plan.cleanupTargets) {
    await rm(target, { recursive: true, force: true });
  }

  return {
    hookConfigPath: plan.hookConfigPath,
    cleanedAgentDirs: plan.cleanupTargets,
  };
}

export async function prepareAgentGuardrails(
  repositoryRoot: string,
  options: AgentGuardrailsOptions,
): Promise<PreparedAgentGuardrails> {
  const plan = await planAgentGuardrails(repositoryRoot, options);
  return applyAgentGuardrails(plan);
}
