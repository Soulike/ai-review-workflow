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
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);
const entrypoint = fileURLToPath(
  new URL("./prepare-review.ts", import.meta.url),
);
const verifyCommentMemoryEntrypoint = fileURLToPath(
  new URL("./verify-comment-memory.ts", import.meta.url),
);

async function startGitHubApiServer(
  t: test.TestContext,
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<string> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  assert(address !== null && typeof address === "object");
  t.after(
    () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  );
  return `http://127.0.0.1:${address.port}`;
}

test("prepare-review CLI wires env vars, computes three-dot diff, embeds additive consumer checklists in repository-review-prompt.md, writes hook config, and cleans workspace", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "prepare-review-cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const source = path.join(root, "source");
  const workspace = path.join(root, "workspace");
  const consumer = path.join(workspace, "consumer");
  const homeDir = path.join(root, "home");
  const stagingChecklistsDir = path.join(
    root,
    "staging",
    "consumer-checklists",
  );
  const promptOutput = path.join(
    root,
    "staging",
    "repository-review-prompt.md",
  );
  const diffSummaryOutput = path.join(root, "staging", "diff-summary.txt");
  const reviewBaselineOutput = path.join(
    root,
    "staging",
    "review-baseline.json",
  );
  const commentMemoryDir = path.join(root, "staging", "comment-memory");

  await mkdir(path.join(source, "custom-checklists"), { recursive: true });
  await mkdir(path.join(source, ".github", "agents"), { recursive: true });
  await mkdir(homeDir, { recursive: true });
  await mkdir(commentMemoryDir, { recursive: true });

  const stateBody = "# AI Review State\n\n## Baseline\n- round: 1\n";
  await writeFile(
    path.join(commentMemoryDir, "ai-review-state.md"),
    `${stateBody}\n`,
  );
  await writeFile(
    path.join(commentMemoryDir, "other-workflow.md"),
    "other workflow state\n",
  );

  const apiBaseUrl = await startGitHubApiServer(t, (_req, res) => {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(
      JSON.stringify([
        {
          id: 501,
          html_url: "https://github.com/octo/cli/pull/7#issuecomment-501",
          user: { login: "github-actions[bot]", type: "Bot" },
          body: [
            "### Comment Memory",
            "``````gh-aw-comment-memory:ai-review-state",
            stateBody.trim(),
            "``````",
            "<!-- gh-aw-agentic-workflow: AI Review -->",
          ].join("\n"),
        },
      ]),
    );
  });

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
    path.join(source, "custom-checklists", "security.md"),
    "---\ndescription: Additive custom security checklist.\n---\nCheck custom security.\n",
  );
  await writeFile(
    path.join(source, "custom-checklists", "domain.md"),
    "---\ndescription: Custom domain checklist.\n---\nCheck custom domain.\n",
  );
  await git(source, "add", ".");
  await git(source, "commit", "-qm", "fork");
  const mergeBaseSha = await git(source, "rev-parse", "HEAD");

  // PR branch change
  await git(source, "checkout", "-q", "-b", "feature");
  await writeFile(path.join(source, "change.txt"), "pr change\n");
  await git(source, "add", ".");
  await git(source, "commit", "-qm", "head");
  const headSha = await git(source, "rev-parse", "HEAD");
  await git(source, "update-ref", "refs/pull/7/head", headSha);

  // Target branch advances after fork
  await git(source, "checkout", "-q", "-");
  await writeFile(path.join(source, "main-only.txt"), "target advance\n");
  await git(source, "add", ".");
  await git(source, "commit", "-qm", "base tip");
  const baseSha = await git(source, "rev-parse", "HEAD");

  await execute("git", ["clone", "--quiet", source, workspace]);
  await git(workspace, "checkout", "--quiet", baseSha);
  await execute("git", ["clone", "--quiet", source, consumer]);
  await git(consumer, "checkout", "--quiet", baseSha);

  const { stdout } = await execute(
    process.execPath,
    [
      entrypoint,
      "--repository-root",
      consumer,
      "--workspace-root",
      workspace,
      "--staging-checklists-dir",
      stagingChecklistsDir,
      "--review-prompt-output",
      promptOutput,
      "--diff-summary-output",
      diffSummaryOutput,
      "--review-baseline-output",
      reviewBaselineOutput,
      "--comment-memory-dir",
      commentMemoryDir,
    ],
    {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: homeDir,
        AI_REVIEW_REASONING_EFFORT: "high",
        AI_REVIEW_PROMPT_PATH: "review.md",
        AI_REVIEW_CHECKLISTS_PATH: "custom-checklists",
        AI_REVIEW_BASE_SHA: baseSha,
        AI_REVIEW_HEAD_SHA: headSha,
        AI_REVIEW_PR_NUMBER: "7",
        GITHUB_TOKEN: "fake-token",
        GITHUB_REPOSITORY: "octo/cli",
        GITHUB_API_URL: apiBaseUrl,
      },
    },
  );

  assert.match(stdout, /staged 2 additive consumer review checklist/u);
  const promptText = await readFile(promptOutput, "utf8");
  assert.match(
    promptText,
    /^CLI base prompt\.\n\n## Additional consumer review checklists/u,
  );
  assert.doesNotMatch(promptText, /force-full/u);
  assert.match(promptText, /`consumer:domain`/u);
  assert.match(promptText, /`consumer:security`/u);

  // No standalone checklists-index.md file is created
  const stagingEntries = (await readdir(path.join(root, "staging"))).sort();
  assert.ok(!stagingEntries.includes("checklists-index.md"));

  const diffSummary = await readFile(diffSummaryOutput, "utf8");
  assert.match(diffSummary, new RegExp(`Base SHA: ${baseSha}`, "u"));
  assert.match(diffSummary, new RegExp(`Merge Base SHA: ${mergeBaseSha}`, "u"));
  assert.match(diffSummary, new RegExp(`Head SHA: ${headSha}`, "u"));
  assert.match(
    diffSummary,
    new RegExp(`Comparison: ${mergeBaseSha}\\.\\.${headSha}`, "u"),
  );
  assert.match(diffSummary, /change\.txt/u);
  assert.doesNotMatch(diffSummary, /main-only\.txt/u);
  assert.deepEqual(JSON.parse(await readFile(reviewBaselineOutput, "utf8")), {
    baseSha,
    mergeBaseSha,
    headSha,
    comparison: `${mergeBaseSha}..${headSha}`,
    forceFull: false,
    incremental: {
      status: "fallback-full",
      reason: "missing or invalid prior merge_base_sha or reviewed_head_sha",
    },
  });

  assert.deepEqual((await readdir(stagingChecklistsDir)).sort(), [
    "domain.md",
    "security.md",
  ]);
  assert.deepEqual(await readdir(commentMemoryDir), ["ai-review-state.md"]);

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

  // Omitted checklists-path still cleans stale staged checklists, omits index section, writes hook config, and cleans workspace agents
  await mkdir(path.join(workspace, ".github", "agents"), { recursive: true });
  await writeFile(
    path.join(workspace, ".github", "agents", "recreated.agent.md"),
    "should be cleaned even when checklists-path is omitted\n",
  );
  await rm(
    path.join(homeDir, ".copilot", "hooks", "ai-review-guardrails.json"),
  );

  const { stdout: withoutChecklistsStdout } = await execute(
    process.execPath,
    [
      entrypoint,
      "--repository-root",
      consumer,
      "--workspace-root",
      workspace,
      "--staging-checklists-dir",
      stagingChecklistsDir,
      "--review-prompt-output",
      promptOutput,
      "--diff-summary-output",
      diffSummaryOutput,
      "--review-baseline-output",
      reviewBaselineOutput,
      "--comment-memory-dir",
      commentMemoryDir,
    ],
    {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: homeDir,
        AI_REVIEW_REASONING_EFFORT: "high",
        AI_REVIEW_PROMPT_PATH: "review.md",
        AI_REVIEW_BASE_SHA: baseSha,
        AI_REVIEW_HEAD_SHA: headSha,
        AI_REVIEW_PR_NUMBER: "7",
        GITHUB_TOKEN: "fake-token",
        GITHUB_REPOSITORY: "octo/cli",
        GITHUB_API_URL: apiBaseUrl,
      },
    },
  );
  assert.match(
    withoutChecklistsStdout,
    /no custom consumer review checklists/u,
  );
  assert.equal(await readFile(promptOutput, "utf8"), "CLI base prompt.\n");
  assert.equal(
    await readFile(path.join(commentMemoryDir, "ai-review-state.md"), "utf8"),
    `${stateBody}\n`,
  );
  await assert.rejects(readdir(stagingChecklistsDir), { code: "ENOENT" });
  await assert.rejects(readdir(path.join(workspace, ".github", "agents")), {
    code: "ENOENT",
  });
  const recreatedHookConfig: unknown = JSON.parse(
    await readFile(
      path.join(homeDir, ".copilot", "hooks", "ai-review-guardrails.json"),
      "utf8",
    ),
  );
  assert(
    typeof recreatedHookConfig === "object" &&
      recreatedHookConfig !== null &&
      "version" in recreatedHookConfig &&
      recreatedHookConfig.version === 1,
  );

  // Invalid checklists-path reports clean error on stderr with exit code 1
  await assert.rejects(
    execute(
      process.execPath,
      [
        entrypoint,
        "--repository-root",
        consumer,
        "--staging-checklists-dir",
        stagingChecklistsDir,
        "--review-prompt-output",
        promptOutput,
        "--diff-summary-output",
        diffSummaryOutput,
        "--review-baseline-output",
        reviewBaselineOutput,
        "--comment-memory-dir",
        commentMemoryDir,
      ],
      {
        env: {
          PATH: process.env.PATH ?? "",
          HOME: homeDir,
          AI_REVIEW_REASONING_EFFORT: "high",
          AI_REVIEW_CHECKLISTS_PATH: "does-not-exist",
          AI_REVIEW_BASE_SHA: baseSha,
          AI_REVIEW_HEAD_SHA: headSha,
          AI_REVIEW_PR_NUMBER: "7",
          GITHUB_TOKEN: "fake-token",
          GITHUB_REPOSITORY: "octo/cli",
          GITHUB_API_URL: apiBaseUrl,
        },
      },
    ),
    (error: unknown) => {
      assert(error instanceof Error);
      assert("code" in error && error.code === 1);
      assert("stderr" in error && typeof error.stderr === "string");
      assert.match(error.stderr, /checklists-path/u);
      assert("stdout" in error && error.stdout === "");
      return true;
    },
  );
});

test("prepare-review CLI forwards explicit App bot and forced full mode while preserving prior memory", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "prepare-review-app-cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, "source");
  const consumer = path.join(root, "consumer");
  const home = path.join(root, "home");
  const prompt = path.join(root, "staging", "repository-review-prompt.md");
  const diff = path.join(root, "staging", "diff-summary.txt");
  const baselineOutput = path.join(root, "staging", "review-baseline.json");
  const commentMemoryDir = path.join(root, "staging", "comment-memory");
  const staging = path.join(root, "staging", "checklists");
  await mkdir(home, { recursive: true });
  await mkdir(commentMemoryDir, { recursive: true });
  await mkdir(path.join(source, "custom-checklists"), { recursive: true });
  const statePath = path.join(commentMemoryDir, "ai-review-state.md");
  const verifierOutput = path.join(root, "verify-comment-memory.outputs");
  const bot = "review-app[bot]";
  let origin = { login: bot, type: "Bot" };
  let commentRequests = 0;
  const git = async (cwd: string, ...args: string[]) =>
    (await execute("git", ["-C", cwd, ...args])).stdout.trim();
  await git(source, "init", "-q");
  await git(source, "config", "user.email", "cli@example.invalid");
  await git(source, "config", "user.name", "CLI Test");
  await writeFile(path.join(source, "review.md"), "App base criteria.\n");
  await writeFile(
    path.join(source, "custom-checklists", "domain.md"),
    "---\ndescription: App consumer checklist.\n---\nCheck domain.\n",
  );
  await git(source, "add", ".");
  await git(source, "commit", "-qm", "base");
  const base = await git(source, "rev-parse", "HEAD");
  await writeFile(path.join(source, "change.txt"), "app change\n");
  await git(source, "add", ".");
  await git(source, "commit", "-qm", "head");
  const head = await git(source, "rev-parse", "HEAD");
  await git(source, "update-ref", "refs/pull/11/head", head);
  await execute("git", ["clone", "--quiet", source, consumer]);
  await git(consumer, "checkout", "--quiet", base);

  const stateBody = [
    "---",
    `base_sha: "${base}"`,
    `merge_base_sha: "${base}"`,
    `reviewed_head_sha: "${head}"`,
    'prior_review_id: "none"',
    "---",
    "",
    "# AI Review State",
    "",
  ].join("\n");
  await writeFile(statePath, stateBody);
  const apiBaseUrl = await startGitHubApiServer(t, (req, res) => {
    commentRequests += 1;
    if (!req.url?.startsWith("/repos/octo/cli/issues/11/comments")) {
      res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ message: `Unexpected path ${req.url ?? ""}` }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(
      JSON.stringify([
        {
          id: 701,
          user: origin,
          body: [
            "``````gh-aw-comment-memory:ai-review-state",
            stateBody.trim(),
            "``````",
            "<!-- gh-aw-agentic-workflow: AI Review -->",
          ].join("\n"),
        },
      ]),
    );
  });

  const args = [
    entrypoint,
    "--repository-root",
    consumer,
    "--staging-checklists-dir",
    staging,
    "--review-prompt-output",
    prompt,
    "--diff-summary-output",
    diff,
    "--review-baseline-output",
    baselineOutput,
    "--comment-memory-dir",
    commentMemoryDir,
  ];
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    AI_REVIEW_REASONING_EFFORT: "high",
    AI_REVIEW_PROMPT_PATH: "review.md",
    AI_REVIEW_BASE_SHA: base,
    AI_REVIEW_HEAD_SHA: head,
    AI_REVIEW_PR_NUMBER: "11",
    AI_REVIEW_REPOSITORY: "octo/cli",
    GITHUB_TOKEN: "fake-token",
    GITHUB_REPOSITORY: "Soulike/ai-review-workflow",
    GITHUB_API_URL: apiBaseUrl,
  };
  await writeFile(
    path.join(commentMemoryDir, "unrelated-slot.md"),
    "unrelated slot\n",
  );
  const verified = await execute(
    process.execPath,
    [verifyCommentMemoryEntrypoint, "--comment-memory-dir", commentMemoryDir],
    {
      env: {
        ...env,
        AI_REVIEW_TRUSTED_BOT_LOGIN: bot,
        GITHUB_OUTPUT: verifierOutput,
      },
    },
  );
  assert.match(verified.stdout, /Verified 1 comment-memory origin/u);
  const verifiedBaselineOutput = await readFile(verifierOutput, "utf8");
  assert.equal(
    verifiedBaselineOutput,
    `prior-baseline=${JSON.stringify({ status: "valid", mergeBaseSha: base, reviewedHeadSha: head })}\n`,
  );
  assert.deepEqual(await readdir(commentMemoryDir), ["ai-review-state.md"]);
  assert.equal(await readFile(statePath, "utf8"), stateBody);
  const { stdout } = await execute(
    process.execPath,
    [...args, "--trusted-bot-login", bot, "--force-full"],
    { env },
  );
  assert.match(stdout, /force-full: true/u);
  assert.match(
    await readFile(prompt, "utf8"),
    /^App base criteria\.\n\n## Forced full review/u,
  );
  assert.match(await readFile(prompt, "utf8"), /force-full: true/u);
  const forcedDiff = await readFile(diff, "utf8");
  assert.match(forcedDiff, /change\.txt/u);
  assert.doesNotMatch(forcedDiff, /Incremental Comparison:/u);
  assert.deepEqual(JSON.parse(await readFile(baselineOutput, "utf8")), {
    baseSha: base,
    mergeBaseSha: base,
    headSha: head,
    comparison: `${base}..${head}`,
    forceFull: true,
    incremental: {
      status: "fallback-full",
      reason: "explicit full review",
    },
  });
  assert.equal(await readFile(statePath, "utf8"), stateBody);

  const requestsBeforePreparation = commentRequests;
  await execute(process.execPath, [...args, "--skip-comment-memory"], {
    env: {
      ...env,
      AI_REVIEW_TRUSTED_BOT_LOGIN: bot,
      AI_REVIEW_FORCE_FULL: "false",
      AI_REVIEW_VERIFIED_PRIOR_BASELINE: verifiedBaselineOutput
        .trimEnd()
        .slice("prior-baseline=".length),
    },
  });
  assert.equal(commentRequests, requestsBeforePreparation);
  assert.equal(await readFile(prompt, "utf8"), "App base criteria.\n");
  const headTree = await git(consumer, "rev-parse", `${head}^{tree}`);
  assert.deepEqual(JSON.parse(await readFile(baselineOutput, "utf8")), {
    baseSha: base,
    mergeBaseSha: base,
    headSha: head,
    comparison: `${base}..${head}`,
    forceFull: false,
    incremental: {
      status: "eligible",
      priorMergeBaseSha: base,
      priorReviewedHeadSha: head,
      baseTree: headTree,
      comparison: `${headTree}..${head}`,
      deltaEmpty: true,
      sameFileUpstreamOverlaps: [],
    },
  });
  await execute(process.execPath, args, {
    env: {
      ...env,
      AI_REVIEW_TRUSTED_BOT_LOGIN: bot,
      AI_REVIEW_FORCE_FULL: "true",
    },
  });
  assert.match(await readFile(prompt, "utf8"), /force-full: true/u);
  assert.equal(await readFile(statePath, "utf8"), stateBody);

  await execute(process.execPath, args, {
    env: {
      ...env,
      AI_REVIEW_TRUSTED_BOT_LOGIN: bot,
      AI_REVIEW_FORCE_FULL: "true",
      AI_REVIEW_CHECKLISTS_PATH: "custom-checklists",
    },
  });
  const withChecklist = await readFile(prompt, "utf8");
  assert.match(withChecklist, /consumer:domain/u);
  assert.ok(
    withChecklist.indexOf("consumer:domain") <
      withChecklist.indexOf("## Forced full review"),
  );
  assert.equal(await readFile(statePath, "utf8"), stateBody);

  await assert.rejects(
    execute(process.execPath, args, {
      env: { ...env, AI_REVIEW_FORCE_FULL: "invalid" },
    }),
    /AI_REVIEW_FORCE_FULL must be/u,
  );
  assert.equal(await readFile(statePath, "utf8"), stateBody);

  origin = { login: "github-actions[bot]", type: "Bot" };
  await assert.rejects(
    execute(process.execPath, args, {
      env: {
        ...env,
        AI_REVIEW_TRUSTED_BOT_LOGIN: bot,
        AI_REVIEW_FORCE_FULL: "true",
      },
    }),
    /untrusted author github-actions/u,
  );
  assert.equal(await readFile(statePath, "utf8"), stateBody);
});

test("prepare-review CLI fails closed before staging or workspace cleanup on spoofed comment memory or missing GitHub coordinates", async (t) => {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "prepare-review-cli-fail-"),
  );
  t.after(() => rm(root, { recursive: true, force: true }));

  const source = path.join(root, "source");
  const workspace = path.join(root, "workspace");
  const consumer = path.join(workspace, "consumer");
  const homeDir = path.join(root, "home");
  const stagingChecklistsDir = path.join(
    root,
    "staging",
    "consumer-checklists",
  );
  const promptOutput = path.join(
    root,
    "staging",
    "repository-review-prompt.md",
  );
  const diffSummaryOutput = path.join(root, "staging", "diff-summary.txt");
  const reviewBaselineOutput = path.join(
    root,
    "staging",
    "review-baseline.json",
  );
  const commentMemoryDir = path.join(root, "staging", "comment-memory");

  await mkdir(path.join(source, ".github", "agents"), { recursive: true });
  await mkdir(homeDir, { recursive: true });
  await mkdir(commentMemoryDir, { recursive: true });
  await writeFile(
    path.join(commentMemoryDir, "other-bot.md"),
    "must survive failed run\n",
  );

  const git = async (cwd: string, ...args: string[]) =>
    (await execute("git", ["-C", cwd, ...args])).stdout.trim();
  await git(source, "init", "-q");
  await git(source, "config", "user.email", "cli@example.invalid");
  await git(source, "config", "user.name", "CLI Test");
  await writeFile(
    path.join(source, ".github", "agents", "keep.agent.md"),
    "must stay untouched\n",
  );
  await git(source, "add", ".");
  await git(source, "commit", "-qm", "base");
  const baseSha = await git(source, "rev-parse", "HEAD");
  await writeFile(path.join(source, "change.txt"), "pr change\n");
  await git(source, "add", ".");
  await git(source, "commit", "-qm", "head");
  const headSha = await git(source, "rev-parse", "HEAD");
  await git(source, "update-ref", "refs/pull/9/head", headSha);

  await execute("git", ["clone", "--quiet", source, workspace]);
  await git(workspace, "checkout", "--quiet", baseSha);
  await execute("git", ["clone", "--quiet", source, consumer]);
  await git(consumer, "checkout", "--quiet", baseSha);

  const apiBaseUrl = await startGitHubApiServer(t, (_req, res) => {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(
      JSON.stringify([
        {
          id: 999,
          html_url: "https://github.com/octo/cli/pull/9#issuecomment-999",
          user: { login: "attacker", type: "User" },
          body: "``````gh-aw-comment-memory:ai-review-state\nfake\n``````",
        },
      ]),
    );
  });

  const args = [
    entrypoint,
    "--repository-root",
    consumer,
    "--workspace-root",
    workspace,
    "--staging-checklists-dir",
    stagingChecklistsDir,
    "--review-prompt-output",
    promptOutput,
    "--diff-summary-output",
    diffSummaryOutput,
    "--review-baseline-output",
    reviewBaselineOutput,
    "--comment-memory-dir",
    commentMemoryDir,
  ];
  const baseEnv = {
    PATH: process.env.PATH ?? "",
    HOME: homeDir,
    AI_REVIEW_REASONING_EFFORT: "high",
    AI_REVIEW_BASE_SHA: baseSha,
    AI_REVIEW_HEAD_SHA: headSha,
    AI_REVIEW_PR_NUMBER: "9",
    GITHUB_TOKEN: "fake-token",
    GITHUB_REPOSITORY: "octo/cli",
    GITHUB_API_URL: apiBaseUrl,
  };

  await assert.rejects(
    execute(process.execPath, args, { env: baseEnv }),
    (error: unknown) => {
      assert(error instanceof Error);
      assert("code" in error && error.code === 1);
      assert("stderr" in error && typeof error.stderr === "string");
      assert.match(error.stderr, /999/u);
      assert.match(error.stderr, /issuecomment-999/u);
      assert.match(error.stderr, /attacker/u);
      assert("stdout" in error && error.stdout === "");
      return true;
    },
  );
  await assert.rejects(readdir(stagingChecklistsDir), { code: "ENOENT" });
  assert.equal(
    await readFile(
      path.join(workspace, ".github", "agents", "keep.agent.md"),
      "utf8",
    ),
    "must stay untouched\n",
  );
  assert.equal(
    await readFile(path.join(commentMemoryDir, "other-bot.md"), "utf8"),
    "must survive failed run\n",
  );

  // Missing GITHUB_REPOSITORY fails closed
  await assert.rejects(
    execute(process.execPath, args, {
      env: { ...baseEnv, GITHUB_REPOSITORY: "" },
    }),
    (error: unknown) => {
      assert(error instanceof Error);
      assert("code" in error && error.code === 1);
      assert("stderr" in error && typeof error.stderr === "string");
      assert.match(error.stderr, /GITHUB_REPOSITORY/u);
      assert("stdout" in error && error.stdout === "");
      return true;
    },
  );

  // Empty GITHUB_TOKEN fails closed
  await assert.rejects(
    execute(process.execPath, args, {
      env: { ...baseEnv, GITHUB_TOKEN: "" },
    }),
    (error: unknown) => {
      assert(error instanceof Error);
      assert("code" in error && error.code === 1);
      assert("stderr" in error && typeof error.stderr === "string");
      assert.match(error.stderr, /GITHUB_TOKEN/u);
      assert("stdout" in error && error.stdout === "");
      return true;
    },
  );
});
