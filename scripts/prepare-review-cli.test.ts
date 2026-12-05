import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);
const entrypoint = fileURLToPath(
  new URL("./prepare-review.ts", import.meta.url),
);

test("prepare-review CLI wires env vars, stages checklists, writes diff summary and default home hook config, and cleans workspace", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "prepare-review-cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const source = path.join(root, "source");
  const workspace = path.join(root, "workspace");
  const consumer = path.join(workspace, "consumer");
  const builtinDir = path.join(workspace, "workflow", "checklists");
  const homeDir = path.join(root, "home");
  const stagingChecklistsDir = path.join(root, "staging", "checklists");
  const indexPath = path.join(root, "staging", "checklists-index.md");
  const promptOutput = path.join(
    root,
    "staging",
    "repository-review-prompt.md",
  );
  const diffSummaryOutput = path.join(root, "staging", "diff-summary.txt");

  await mkdir(path.join(source, "custom-checklists"), { recursive: true });
  await mkdir(path.join(source, ".github", "agents"), { recursive: true });
  await mkdir(homeDir, { recursive: true });

  const git = async (cwd: string, ...args: string[]) =>
    (await execute("git", ["-C", cwd, ...args])).stdout.trim();

  await git(source, "init", "-q");
  await git(source, "config", "user.email", "cli@example.invalid");
  await git(source, "config", "user.name", "CLI Test");
  await writeFile(path.join(source, "review.md"), "CLI base prompt.\n");
  await writeFile(
    path.join(source, ".github", "agents", "unrelated.agent.md"),
    "Unrelated agent.\n",
  );
  await writeFile(
    path.join(source, "custom-checklists", "domain.md"),
    "---\ndescription: Custom domain checklist.\n---\nCheck custom domain.\n",
  );
  await git(source, "add", ".");
  await git(source, "commit", "-qm", "base");
  const baseSha = await git(source, "rev-parse", "HEAD");

  await writeFile(path.join(source, "change.txt"), "pr change\n");
  await git(source, "add", ".");
  await git(source, "commit", "-qm", "head");
  const headSha = await git(source, "rev-parse", "HEAD");
  await git(source, "update-ref", "refs/pull/7/head", headSha);

  await execute("git", ["clone", "--quiet", source, workspace]);
  await git(workspace, "checkout", "--quiet", baseSha);
  await execute("git", ["clone", "--quiet", source, consumer]);
  await git(consumer, "checkout", "--quiet", baseSha);
  await mkdir(builtinDir, { recursive: true });

  await writeFile(
    path.join(builtinDir, "correctness.md"),
    "---\ndescription: Built-in correctness.\n---\nCheck correctness.\n",
  );
  await writeFile(
    path.join(builtinDir, "frontend-web.md"),
    "---\ndescription: Built-in frontend.\n---\nCheck frontend.\n",
  );

  const { stdout } = await execute(
    process.execPath,
    [
      entrypoint,
      "--repository-root",
      consumer,
      "--workspace-root",
      workspace,
      "--builtin-checklists-dir",
      builtinDir,
      "--staging-checklists-dir",
      stagingChecklistsDir,
      "--checklists-index",
      indexPath,
      "--review-prompt-output",
      promptOutput,
      "--diff-summary-output",
      diffSummaryOutput,
    ],
    {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: homeDir,
        AI_REVIEW_REASONING_EFFORT: "high",
        AI_REVIEW_PROMPT_PATH: "review.md",
        AI_REVIEW_CHECKLISTS_PATH: "custom-checklists",
        AI_REVIEW_DISABLED_CHECKLISTS: "frontend-web",
        AI_REVIEW_BASE_SHA: baseSha,
        AI_REVIEW_HEAD_SHA: headSha,
        AI_REVIEW_PR_NUMBER: "7",
        GITHUB_TOKEN: "fake-token",
      },
    },
  );

  assert.match(stdout, /staged 2 review checklist/u);
  assert.equal(await readFile(promptOutput, "utf8"), "CLI base prompt.\n");
  const diffSummary = await readFile(diffSummaryOutput, "utf8");
  assert.match(diffSummary, new RegExp(`Base SHA: ${baseSha}`, "u"));
  assert.match(diffSummary, new RegExp(`Head SHA: ${headSha}`, "u"));
  assert.match(diffSummary, /change\.txt/u);
  assert.deepEqual((await readdir(stagingChecklistsDir)).sort(), [
    "correctness.md",
    "domain.md",
  ]);
  const indexText = await readFile(indexPath, "utf8");
  assert.match(indexText, /`correctness`/u);
  assert.match(indexText, /`domain`/u);
  assert.doesNotMatch(indexText, /frontend-web/u);

  // Verify default $HOME/.copilot/hooks/ai-review-guardrails.json was written
  const defaultHookConfig: unknown = JSON.parse(
    await readFile(
      path.join(homeDir, ".copilot", "hooks", "ai-review-guardrails.json"),
      "utf8",
    ),
  );
  assert(
    typeof defaultHookConfig === "object" &&
      defaultHookConfig !== null &&
      "version" in defaultHookConfig &&
      defaultHookConfig.version === 1,
  );
  await assert.rejects(readdir(path.join(workspace, ".github", "agents")), {
    code: "ENOENT",
  });
  assert.equal(
    await readFile(
      path.join(consumer, ".github", "agents", "unrelated.agent.md"),
      "utf8",
    ),
    "Unrelated agent.\n",
  );

  // Invalid checklist setting reports clean error on stderr with exit code 1
  await assert.rejects(
    execute(
      process.execPath,
      [
        entrypoint,
        "--repository-root",
        consumer,
        "--builtin-checklists-dir",
        builtinDir,
        "--staging-checklists-dir",
        stagingChecklistsDir,
        "--checklists-index",
        indexPath,
        "--review-prompt-output",
        promptOutput,
        "--diff-summary-output",
        diffSummaryOutput,
      ],
      {
        env: {
          PATH: process.env.PATH ?? "",
          HOME: homeDir,
          AI_REVIEW_REASONING_EFFORT: "high",
          AI_REVIEW_DISABLED_CHECKLISTS: "unknown-builtin",
          AI_REVIEW_BASE_SHA: baseSha,
          AI_REVIEW_HEAD_SHA: headSha,
          AI_REVIEW_PR_NUMBER: "7",
          GITHUB_TOKEN: "fake-token",
        },
      },
    ),
    (error: unknown) => {
      assert(error instanceof Error);
      assert("code" in error && error.code === 1);
      assert("stderr" in error && typeof error.stderr === "string");
      assert.match(error.stderr, /unknown built-in checklist/u);
      assert("stdout" in error && error.stdout === "");
      return true;
    },
  );
});
