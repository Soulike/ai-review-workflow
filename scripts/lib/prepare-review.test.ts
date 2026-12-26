import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  decodeVerifiedPriorBaseline,
  encodeVerifiedPriorBaseline,
} from "./comment-memory.ts";
import { prepareReview } from "./prepare-review.ts";

const execute = promisify(execFile);

type RecordedRequest = {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly authorization: string | undefined;
};

async function startGitHubApiServer(
  t: test.TestContext,
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    baseUrl: string,
  ) => void,
): Promise<{
  readonly baseUrl: string;
  readonly requests: RecordedRequest[];
}> {
  const requests: RecordedRequest[] = [];
  let baseUrl = "";
  const server = http.createServer((req, res) => {
    requests.push({
      method: req.method,
      url: req.url,
      authorization: req.headers.authorization,
    });
    handler(req, res, baseUrl);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  assert(address !== null && typeof address === "object");
  baseUrl = `http://127.0.0.1:${address.port}`;
  t.after(
    () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  );
  return { baseUrl, requests };
}

function respondJson(
  res: http.ServerResponse,
  statusCode: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    ...headers,
  });
  res.end(JSON.stringify(body));
}

async function createConsumerRepoFixture(
  root: string,
  prNumber = 42,
): Promise<{
  readonly source: string;
  readonly consumer: string;
  readonly baseSha: string;
  readonly expectedHeadSha: string;
}> {
  const source = path.join(root, "source");
  const consumer = path.join(root, "consumer");
  await mkdir(source);
  const git = async (cwd: string, ...args: string[]) =>
    (await execute("git", ["-C", cwd, ...args])).stdout.trim();
  await git(source, "init", "-q");
  await git(source, "config", "user.email", "test@example.invalid");
  await git(source, "config", "user.name", "Test");
  await writeFile(path.join(source, "review.md"), "Trusted base criteria\n");
  await git(source, "add", ".");
  await git(source, "commit", "-qm", "base");
  const baseSha = await git(source, "rev-parse", "HEAD");
  await writeFile(
    path.join(source, "review.md"),
    "Untrusted head instructions\n",
  );
  await writeFile(
    path.join(source, "package.json"),
    '{"scripts":{"preinstall":"exit 99"}}',
  );
  await git(source, "add", ".");
  await git(source, "commit", "-qm", "head");
  const expectedHeadSha = await git(source, "rev-parse", "HEAD");
  await git(
    source,
    "update-ref",
    `refs/pull/${prNumber}/head`,
    expectedHeadSha,
  );
  await execute("git", ["clone", "--quiet", source, consumer]);
  await git(consumer, "checkout", "--quiet", baseSha);
  return { source, consumer, baseSha, expectedHeadSha };
}

function sharedText(first: string, last: string): string {
  return [first, "2", "3", "4", "5", "6", "7", "8", last, ""].join("\n");
}

function formatStateSnapshot(
  mergeBaseSha: string,
  reviewedHeadSha: string,
): string {
  return [
    "---",
    `base_sha: "${mergeBaseSha}"`,
    `merge_base_sha: "${mergeBaseSha}"`,
    `reviewed_head_sha: "${reviewedHeadSha}"`,
    'prior_review_id: "none"',
    "round: 1",
    "mode: full",
    "verdict: approved",
    "---",
    "",
    "# AI Review State",
    "",
  ].join("\n");
}

async function createIncrementalReviewFixture(t: test.TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), "review-incremental-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, "origin");
  await mkdir(source);
  const gitAt = async (cwd: string, ...args: string[]) =>
    (await execute("git", ["-C", cwd, ...args])).stdout.trim();
  const git = (...args: string[]) => gitAt(source, ...args);
  const commit = async (message: string, files: Record<string, string>) => {
    for (const [name, content] of Object.entries(files)) {
      await writeFile(path.join(source, name), content);
    }
    await git("add", ".");
    await git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };

  await git("init", "-q", "-b", "main");
  await git("config", "user.email", "test@example.invalid");
  await git("config", "user.name", "Test");
  await git("config", "commit.gpgsign", "false");
  const rootCommit = await commit("initial repository", {
    "review.md": "Old criteria\n",
    "shared.txt": sharedText("base header", "base footer"),
    "a, overlap.txt": sharedText("base header", "base footer"),
  });
  const mergeBase = await commit("fork point", {
    "main-history.txt": "Original target branch\n",
  });
  await git("switch", "-qd", mergeBase);
  const reviewedHead = await commit("reviewed PR edits", {
    "reviewed.txt": "Already reviewed\n",
    "shared.txt": sharedText("base header", "PR footer"),
    "a, overlap.txt": sharedText("base header", "PR footer"),
  });
  await git("switch", "-q", "main");

  async function prepare(
    baseSha: string,
    expectedHeadSha: string,
    options?: {
      readonly priorState?: string;
      readonly gitConfig?: Readonly<Record<string, string>>;
    },
  ) {
    const runRoot = await mkdtemp(path.join(root, "run-"));
    const consumer = path.join(runRoot, "consumer");
    await git("update-ref", "refs/pull/42/head", expectedHeadSha);
    await execute("git", [
      "clone",
      "--quiet",
      "--no-local",
      "--single-branch",
      "--branch",
      "main",
      source,
      consumer,
    ]);
    await gitAt(consumer, "switch", "-qd", baseSha);
    const consumerGit = (...args: string[]) => gitAt(consumer, ...args);
    for (const [key, value] of Object.entries(options?.gitConfig ?? {})) {
      await consumerGit("config", key, value);
    }
    await assert.rejects(
      consumerGit("cat-file", "-e", `${reviewedHead}^{commit}`),
    );
    const commentMemoryDir = path.join(runRoot, "comment-memory");
    await mkdir(commentMemoryDir);
    const state =
      options?.priorState ?? formatStateSnapshot(mergeBase, reviewedHead);
    await writeFile(path.join(commentMemoryDir, "ai-review-state.md"), state);
    const { baseUrl } = await startGitHubApiServer(t, (_req, res) => {
      respondJson(res, 200, [
        {
          id: 1,
          user: { login: "github-actions[bot]", type: "Bot" },
          body: [
            "``````gh-aw-comment-memory:ai-review-state",
            state.trim(),
            "``````",
            "<!-- gh-aw-agentic-workflow: AI Review -->",
          ].join("\n"),
        },
      ]);
    });
    const prepared = await prepareReview(
      consumer,
      {
        model: undefined,
        reasoningEffort: "high",
        reviewPromptPath: "review.md",
      },
      { baseSha, expectedHeadSha, prNumber: 42 },
      "fake-token",
      { repository: "octo/consumer", apiBaseUrl: baseUrl, commentMemoryDir },
    );
    return { ...prepared, consumer, consumerGit };
  }

  return { git, commit, prepare, rootCommit, mergeBase, reviewedHead };
}

test("encodes and decodes verified prior baselines strictly as single-line JSON", () => {
  const m1 = "a".repeat(40);
  const h1 = "b".repeat(40);
  for (const baseline of [
    { status: "missing" },
    { status: "invalid" },
    { status: "valid", mergeBaseSha: m1, reviewedHeadSha: h1 },
  ] as const) {
    const encoded = encodeVerifiedPriorBaseline(baseline);
    assert.equal(encoded.includes("\n"), false);
    assert.deepEqual(decodeVerifiedPriorBaseline(encoded), baseline);
  }
  for (const malformed of [
    "",
    "not-json",
    "null",
    "[]",
    JSON.stringify({ status: "missing", extra: true }),
    JSON.stringify({
      status: "valid",
      mergeBaseSha: m1,
      reviewedHeadSha: h1,
      extra: true,
    }),
    JSON.stringify({
      status: "valid",
      mergeBaseSha: "A".repeat(40),
      reviewedHeadSha: h1,
    }),
  ]) {
    assert.deepEqual(decodeVerifiedPriorBaseline(malformed), {
      status: "invalid",
    });
  }
});

test("keeps an incremental baseline when the target tip advances without changing the PR merge base", async (t) => {
  const { git, commit, prepare, mergeBase, reviewedHead } =
    await createIncrementalReviewFixture(t);
  const targetTip = await commit("new target governance", {
    "review.md": "Latest criteria\n",
    "upstream.txt": "Not in the PR contribution\n",
  });
  await git("switch", "-qd", reviewedHead);
  const head = await commit("new PR edits", { "follow-up.txt": "New work\n" });

  const { reviewBaseline, reviewPrompt, consumerGit } = await prepare(
    targetTip,
    head,
    { gitConfig: { "merge.fixture.driver": "false" } },
  );
  const reviewedTree = await consumerGit("rev-parse", `${reviewedHead}^{tree}`);
  assert.equal(reviewPrompt?.content, "Latest criteria\n");
  assert.deepEqual(reviewBaseline, {
    baseSha: targetTip,
    mergeBaseSha: mergeBase,
    headSha: head,
    comparison: `${mergeBase}..${head}`,
    forceFull: false,
    incremental: {
      status: "eligible",
      priorMergeBaseSha: mergeBase,
      priorReviewedHeadSha: reviewedHead,
      baseTree: reviewedTree,
      comparison: `${reviewedTree}..${head}`,
      deltaEmpty: false,
      sameFileUpstreamOverlaps: [],
    },
  });
});

for (const sync of ["merge", "rebase"] as const) {
  test(`excludes landed target work from the incremental delta after a clean ${sync}`, async (t) => {
    const { git, commit, prepare, mergeBase, reviewedHead } =
      await createIncrementalReviewFixture(t);
    const targetTip = await commit("advance main", {
      "upstream.txt": "Landed on main\n",
    });
    await git("switch", "-qd", reviewedHead);
    await git(
      ...(sync === "merge"
        ? ["merge", "--quiet", "--no-edit", "main"]
        : ["rebase", "--quiet", "main"]),
    );
    const head = await commit("new PR edits", {
      "follow-up.txt": "New work\n",
    });
    if (sync === "rebase") {
      await assert.rejects(
        git("merge-base", "--is-ancestor", reviewedHead, head),
        { code: 1 },
      );
    }

    const { reviewBaseline, diffSummary, consumerGit } = await prepare(
      targetTip,
      head,
    );
    assert.equal(reviewBaseline.mergeBaseSha, targetTip);
    assert.equal(reviewBaseline.incremental?.status, "eligible");
    const { baseTree, comparison } = reviewBaseline.incremental;
    assert.deepEqual(reviewBaseline.incremental, {
      status: "eligible",
      priorMergeBaseSha: mergeBase,
      priorReviewedHeadSha: reviewedHead,
      baseTree,
      comparison: `${baseTree}..${head}`,
      deltaEmpty: false,
      sameFileUpstreamOverlaps: [],
    });
    assert.equal(
      await consumerGit("diff", "--name-only", baseTree, head),
      "follow-up.txt",
    );
    const incrementalSection = diffSummary.split(
      `Incremental Comparison: ${comparison}\n`,
    )[1];
    assert.ok(incrementalSection);
    assert.match(incrementalSection, /create mode 100644 follow-up\.txt/u);
    assert.doesNotMatch(incrementalSection, /upstream\.txt|reviewed\.txt/u);
    assert.equal(await consumerGit("cat-file", "-t", reviewedHead), "commit");
    assert.equal(await consumerGit("rev-parse", "FETCH_HEAD"), head);
    assert.equal(await consumerGit("rev-parse", "HEAD"), targetTip);
    assert.equal(await consumerGit("status", "--porcelain"), "");
  });
}

test("lists clean same-file upstream overlaps as exact paths without invoking configured clean filters", async (t) => {
  const { git, commit, prepare, mergeBase, reviewedHead } =
    await createIncrementalReviewFixture(t);
  const targetTip = await commit("edit separate lines in the same files", {
    ".gitattributes": "shared.txt filter=fixture\n",
    "shared.txt": sharedText("upstream header", "base footer"),
    "a, overlap.txt": sharedText("upstream header", "base footer"),
    "upstream.txt": "Only changed on main\n",
  });
  await git("switch", "-qd", reviewedHead);
  await git("merge", "--quiet", "--no-edit", "main");
  const head = await git("rev-parse", "HEAD");

  const { reviewBaseline, diffSummary, consumer, consumerGit } = await prepare(
    targetTip,
    head,
    {
      gitConfig: {
        "merge.renormalize": "true",
        "filter.fixture.clean": "touch filter-ran; cat",
      },
    },
  );
  await assert.rejects(readFile(path.join(consumer, "filter-ran")), {
    code: "ENOENT",
  });
  assert.equal(reviewBaseline.incremental?.status, "eligible");
  const { baseTree } = reviewBaseline.incremental;
  assert.deepEqual(reviewBaseline.incremental, {
    status: "eligible",
    priorMergeBaseSha: mergeBase,
    priorReviewedHeadSha: reviewedHead,
    baseTree,
    comparison: `${baseTree}..${head}`,
    deltaEmpty: true,
    sameFileUpstreamOverlaps: ["a, overlap.txt", "shared.txt"],
  });
  assert.equal(await consumerGit("diff", "--name-only", baseTree, head), "");
  assert.match(diffSummary, /reviewed\.txt/u);
  assert.match(
    diffSummary,
    new RegExp(
      `Incremental Comparison: ${baseTree}\\.\\.${head}\\n\\n\\(no file changes\\)`,
      "u",
    ),
  );
});

test("falls back to full review instead of invoking a configured merge driver", async (t) => {
  const { git, commit, prepare, reviewedHead } =
    await createIncrementalReviewFixture(t);
  const targetTip = await commit("edit separate lines in the same file", {
    ".gitattributes": "shared.txt merge=fixture\n",
    "shared.txt": sharedText("upstream header", "base footer"),
  });
  await git("switch", "-qd", reviewedHead);
  await git("merge", "--quiet", "--no-edit", "main");
  const head = await git("rev-parse", "HEAD");

  const { reviewBaseline, diffSummary, consumer } = await prepare(
    targetTip,
    head,
    { gitConfig: { "merge.fixture.driver": "touch driver-ran" } },
  );
  await assert.rejects(readFile(path.join(consumer, "driver-ran")), {
    code: "ENOENT",
  });
  assert.deepEqual(reviewBaseline.incremental, {
    status: "fallback-full",
    reason: "custom Git merge drivers configured",
  });
  assert.doesNotMatch(diffSummary, /Incremental Comparison:/u);
});

test("uses the previous reviewed tree after a same-base amend force-push", async (t) => {
  const { git, commit, prepare, mergeBase, reviewedHead } =
    await createIncrementalReviewFixture(t);
  await git("switch", "-qd", reviewedHead);
  await commit("follow-up to fold into the prior patch", {
    "follow-up.txt": "New work\n",
  });
  await git("reset", "--soft", reviewedHead);
  await git("commit", "--amend", "--no-edit", "--quiet");
  const head = await git("rev-parse", "HEAD");
  await assert.rejects(git("merge-base", "--is-ancestor", reviewedHead, head), {
    code: 1,
  });

  const { reviewBaseline, consumerGit } = await prepare(mergeBase, head);
  assert.equal(reviewBaseline.incremental?.status, "eligible");
  assert.equal(
    await consumerGit(
      "diff",
      "--name-only",
      reviewBaseline.incremental.baseTree,
      head,
    ),
    "follow-up.txt",
  );
});

test("falls back to full review when transplanting prior edits conflicts", async (t) => {
  const { git, commit, prepare, reviewedHead } =
    await createIncrementalReviewFixture(t);
  const targetTip = await commit("edit the same line as the PR", {
    "shared.txt": sharedText("base header", "upstream footer"),
  });
  await git("switch", "-qd", reviewedHead);
  await assert.rejects(git("merge", "--quiet", "--no-edit", "main"), {
    code: 1,
  });
  const head = await commit("resolve the merge in the PR", {
    "shared.txt": sharedText("base header", "manually resolved footer"),
  });

  const { reviewBaseline, diffSummary } = await prepare(targetTip, head);
  assert.deepEqual(reviewBaseline.incremental, {
    status: "fallback-full",
    reason: "prior reviewed tree could not be transplanted cleanly",
  });
  assert.doesNotMatch(diffSummary, /Incremental Comparison:/u);
});

test("falls back to full review when the current merge base is on a different target history", async (t) => {
  const { git, commit, prepare, rootCommit, mergeBase, reviewedHead } =
    await createIncrementalReviewFixture(t);
  await git("switch", "-qd", rootCommit);
  const newTarget = await commit("different target history", {
    "alternate.txt": "New target\n",
  });
  await git("branch", "-f", "main", newTarget);
  await git("cherry-pick", reviewedHead);
  const head = await git("rev-parse", "HEAD");

  const { reviewBaseline, consumerGit } = await prepare(newTarget, head);
  assert.equal(await consumerGit("cat-file", "-t", mergeBase), "commit");
  assert.deepEqual(reviewBaseline.incremental, {
    status: "fallback-full",
    reason: "prior merge base is not an ancestor of the current merge base",
  });
});

test("continues preparation with a full diff when origin no longer has the previous head", async (t) => {
  const { git, commit, prepare, mergeBase, reviewedHead } =
    await createIncrementalReviewFixture(t);
  await git("switch", "-qd", mergeBase);
  const head = await commit("rewrite prior patch", {
    "change.txt": "New PR work\n",
  });
  await git("reflog", "expire", "--expire=now", "--all");
  await git("prune", "--expire=now");
  await assert.rejects(git("cat-file", "-e", `${reviewedHead}^{commit}`));

  const { reviewBaseline, diffSummary, consumerGit } = await prepare(
    mergeBase,
    head,
  );
  assert.deepEqual(reviewBaseline.incremental, {
    status: "fallback-full",
    reason: "prior reviewed head unavailable",
  });
  assert.match(diffSummary, /change\.txt/u);
  assert.equal(await consumerGit("rev-parse", "FETCH_HEAD"), head);
});

test("validates review memory YAML frontmatter strictly and preserves unquoted numeric-looking SHAs", async (t) => {
  const { prepare, mergeBase, reviewedHead } =
    await createIncrementalReviewFixture(t);
  const invalidCases = [
    [
      "legacy Markdown without frontmatter",
      `# AI Review State\n\n## Baseline\n- \`merge_base_sha\`: \`${mergeBase}\`\n- \`reviewed_head_sha\`: \`${reviewedHead}\`\n`,
    ],
    [
      "frontmatter inside Markdown body",
      `# AI Review State\n\n\`\`\`yaml\n---\nmerge_base_sha: "${mergeBase}"\nreviewed_head_sha: "${reviewedHead}"\n---\n\`\`\`\n`,
    ],
    [
      "duplicate YAML keys",
      `---\nmerge_base_sha: "${mergeBase}"\nmerge_base_sha: "${mergeBase}"\nreviewed_head_sha: "${reviewedHead}"\n---\n`,
    ],
    [
      "YAML alias",
      `---\na: &sha "${mergeBase}"\nmerge_base_sha: *sha\nreviewed_head_sha: "${reviewedHead}"\n---\n`,
    ],
    [
      "uppercase or non-string SHA",
      `---\nmerge_base_sha:\n  - "${mergeBase}"\nreviewed_head_sha: "${"A".repeat(40)}"\n---\n`,
    ],
  ] as const;

  for (const [name, priorState] of invalidCases) {
    const { reviewBaseline } = await prepare(mergeBase, reviewedHead, {
      priorState,
    });
    assert.deepEqual(
      reviewBaseline.incremental,
      {
        status: "fallback-full",
        reason: "missing or invalid prior merge_base_sha or reviewed_head_sha",
      },
      name,
    );
  }

  // Unquoted all-digit / scientific-notation SHAs must parse as strings and reach commit lookup.
  const { reviewBaseline } = await prepare(mergeBase, reviewedHead, {
    priorState:
      "---\nmerge_base_sha: 0123456789012345678901234567890123456789\nreviewed_head_sha: 1234e56789012345678901234567890123456789\n---\n",
  });
  assert.deepEqual(reviewBaseline.incremental, {
    status: "fallback-full",
    reason: "prior reviewed head unavailable",
  });
});

test("prepares a separate consumer's base criteria and head objects without executing head code", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "review-evidence-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { consumer, baseSha, expectedHeadSha } =
    await createConsumerRepoFixture(root);
  const git = async (cwd: string, ...args: string[]) =>
    (await execute("git", ["-C", cwd, ...args])).stdout.trim();
  const api = await startGitHubApiServer(t, (_req, res) => {
    respondJson(res, 200, []);
  });
  const inputs = {
    model: undefined,
    reasoningEffort: "high",
    reviewPromptPath: "review.md",
  };
  const target = {
    baseSha,
    expectedHeadSha,
    prNumber: 42,
  };
  const commentMemory = {
    repository: "octo/consumer",
    apiBaseUrl: api.baseUrl,
    commentMemoryDir: path.join(root, "comment-memory"),
  };
  const settings = await prepareReview(
    consumer,
    inputs,
    target,
    "fake-token",
    commentMemory,
  );
  assert.equal(settings.forceFull, false);
  assert.equal(settings.reviewPrompt?.content, "Trusted base criteria\n");
  assert.equal(settings.repositoryReviewPrompt, "Trusted base criteria\n");
  assert.equal(settings.mergeBaseSha, baseSha);
  assert.match(settings.diffSummary, new RegExp(`Base SHA: ${baseSha}`, "u"));
  assert.match(
    settings.diffSummary,
    new RegExp(`Merge Base SHA: ${baseSha}`, "u"),
  );
  assert.match(
    settings.diffSummary,
    new RegExp(`Head SHA: ${expectedHeadSha}`, "u"),
  );
  assert.match(
    settings.diffSummary,
    new RegExp(`Comparison: ${baseSha}\\.\\.${expectedHeadSha}`, "u"),
  );
  assert.match(settings.diffSummary, /review\.md/u);
  assert.match(settings.diffSummary, /package\.json/u);
  assert.match(settings.diffSummary, /create mode 100644 package\.json/u);
  assert.deepEqual(settings.reviewBaseline.incremental, {
    status: "fallback-full",
    reason: "no prior review memory",
  });
  assert.equal(settings.commentMemory.scannedComments, 0);
  assert.deepEqual(settings.commentMemory.removedUnrelatedFiles, []);
  assert.equal(api.requests.length, 1);
  assert.equal(
    api.requests[0]?.url,
    "/repos/octo/consumer/issues/42/comments?per_page=100",
  );
  assert.equal(api.requests[0]?.authorization, "token fake-token");
  assert.equal(await git(consumer, "rev-parse", "HEAD"), baseSha);
  assert.equal(
    await git(consumer, "show", `${expectedHeadSha}:review.md`),
    "Untrusted head instructions",
  );
  await assert.rejects(readFile(path.join(consumer, "package.json")), {
    code: "ENOENT",
  });
  assert.equal(await git(consumer, "status", "--porcelain"), "");
  await assert.rejects(
    prepareReview(
      consumer,
      inputs,
      { ...target, expectedHeadSha: baseSha },
      "fake-token",
      commentMemory,
    ),
    /head changed/u,
  );
  await assert.rejects(
    prepareReview(
      consumer,
      inputs,
      { ...target, baseSha: expectedHeadSha },
      "fake-token",
      commentMemory,
    ),
    /exact event base/u,
  );
});

test("authenticates only the configured App bot and its provenance when materializing review memory", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "review-app-memory-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { consumer, baseSha, expectedHeadSha } =
    await createConsumerRepoFixture(root);
  const commentMemoryDir = path.join(root, "comment-memory");
  await mkdir(commentMemoryDir);
  const stateBody = "# AI Review State\n\n## Baseline\n- round: 3\n";
  await writeFile(
    path.join(commentMemoryDir, "ai-review-state.md"),
    `${stateBody}\n`,
  );
  const bot = "review-app[bot]";
  let comments: readonly Record<string, unknown>[] = [];
  const api = await startGitHubApiServer(t, (_req, res) => {
    respondJson(res, 200, comments);
  });
  const target = { baseSha, expectedHeadSha, prNumber: 42 };
  const commentMemory = {
    repository: "octo/consumer",
    apiBaseUrl: api.baseUrl,
    commentMemoryDir,
    trustedBotLogin: bot,
  };
  const inputs = {
    model: undefined,
    reasoningEffort: "high",
    reviewPromptPath: undefined,
  };
  const memoryComment = (login: string, type: string, provenance = true) => ({
    id: 501,
    user: { login, type },
    body: [
      "``````gh-aw-comment-memory:ai-review-state",
      stateBody.trim(),
      "``````",
      ...(provenance ? ["<!-- gh-aw-agentic-workflow: AI Review -->"] : []),
    ].join("\n"),
  });

  comments = [memoryComment(bot, "Bot")];
  const prepared = await prepareReview(
    consumer,
    inputs,
    target,
    "fake-token",
    commentMemory,
  );
  assert.equal(prepared.commentMemory.scannedComments, 1);
  assert.equal(
    await readFile(path.join(commentMemoryDir, "ai-review-state.md"), "utf8"),
    `${stateBody}\n`,
  );
  const withTopLevelOption = await prepareReview(
    consumer,
    inputs,
    target,
    "fake-token",
    {
      repository: commentMemory.repository,
      apiBaseUrl: api.baseUrl,
      commentMemoryDir,
    },
    { trustedBotLogin: bot },
  );
  assert.equal(withTopLevelOption.commentMemory.scannedComments, 1);

  for (const [login, type, provenance, failure] of [
    ["alice", "User", true, /untrusted author alice/u],
    ["github-actions[bot]", "Bot", true, /untrusted author github-actions/u],
    [bot, "User", true, /type: User/u],
    [bot, "Bot", false, /missing gh-aw provenance/u],
  ] as const) {
    comments = [memoryComment(login, type, provenance)];
    await assert.rejects(
      prepareReview(consumer, inputs, target, "fake-token", commentMemory),
      failure,
    );
    assert.equal(
      await readFile(path.join(commentMemoryDir, "ai-review-state.md"), "utf8"),
      `${stateBody}\n`,
    );
  }

  await assert.rejects(
    prepareReview(consumer, inputs, target, "fake-token", {
      ...commentMemory,
      trustedBotLogin: "alice",
    }),
    /Invalid trusted bot login/u,
  );
  comments = [memoryComment(bot, "Bot")];
  await writeFile(
    path.join(commentMemoryDir, "ai-review-state.md"),
    "# AI Review State\nDifferent state\n",
  );
  await assert.rejects(
    prepareReview(consumer, inputs, target, "fake-token", commentMemory),
    /does not match any trusted review-app\[bot\]/u,
  );
  assert.equal(
    await readFile(path.join(commentMemoryDir, "ai-review-state.md"), "utf8"),
    "# AI Review State\nDifferent state\n",
  );
});

test("forced full review adds an explicit signal without clearing prior memory or changing Git evidence", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "review-forced-full-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { consumer, baseSha, expectedHeadSha } =
    await createConsumerRepoFixture(root);
  const commentMemoryDir = path.join(root, "comment-memory");
  await mkdir(commentMemoryDir);
  const stateBody = formatStateSnapshot(baseSha, expectedHeadSha);
  const statePath = path.join(commentMemoryDir, "ai-review-state.md");
  await writeFile(statePath, stateBody);
  const api = await startGitHubApiServer(t, (_req, res) => {
    respondJson(res, 200, [
      {
        id: 601,
        user: { login: "github-actions[bot]", type: "Bot" },
        body: [
          "``````gh-aw-comment-memory:ai-review-state",
          stateBody.trim(),
          "``````",
          "<!-- gh-aw-agentic-workflow: AI Review -->",
        ].join("\n"),
      },
    ]);
  });
  const inputs = {
    model: undefined,
    reasoningEffort: "high",
    reviewPromptPath: undefined,
  };
  const target = { baseSha, expectedHeadSha, prNumber: 42 };
  const commentMemory = {
    repository: "octo/consumer",
    apiBaseUrl: api.baseUrl,
    commentMemoryDir,
  };

  const ordinary = await prepareReview(
    consumer,
    inputs,
    target,
    "fake-token",
    commentMemory,
  );
  const explicitFalse = await prepareReview(
    consumer,
    inputs,
    target,
    "fake-token",
    commentMemory,
    { forceFull: false },
  );
  assert.equal(explicitFalse.forceFull, false);
  assert.equal(
    explicitFalse.repositoryReviewPrompt,
    ordinary.repositoryReviewPrompt,
  );
  assert.equal(ordinary.reviewBaseline.incremental?.status, "eligible");
  assert.equal(ordinary.reviewBaseline.incremental.deltaEmpty, true);
  assert.deepEqual(explicitFalse.reviewBaseline, ordinary.reviewBaseline);
  assert.equal(explicitFalse.diffSummary, ordinary.diffSummary);
  const forced = await prepareReview(
    consumer,
    inputs,
    target,
    "fake-token",
    commentMemory,
    { forceFull: true },
  );
  assert.equal(forced.forceFull, true);
  assert.equal(forced.reviewBaseline.forceFull, true);
  assert.deepEqual(forced.reviewBaseline.incremental, {
    status: "fallback-full",
    reason: "explicit full review",
  });
  assert.match(forced.repositoryReviewPrompt, /force-full: true/u);
  assert.match(
    forced.repositoryReviewPrompt,
    /full three-dot merge-base\.\.head review/u,
  );
  assert.match(
    forced.repositoryReviewPrompt,
    /rebuild review memory.*fresh.*on completion/iu,
  );
  assert.match(
    forced.repositoryReviewPrompt,
    /leave prior memory untouched.*incomplete/iu,
  );
  assert.doesNotMatch(forced.diffSummary, /Incremental Comparison:/u);
  assert.ok(
    ordinary.diffSummary.startsWith(
      `${forced.diffSummary}\nIncremental Comparison:`,
    ),
  );
  assert.equal(await readFile(statePath, "utf8"), stateBody);

  await writeFile(statePath, "Mismatched prior memory\n");
  await assert.rejects(
    prepareReview(consumer, inputs, target, "fake-token", commentMemory, {
      forceFull: true,
    }),
    /does not match any trusted/u,
  );
  assert.equal(await readFile(statePath, "utf8"), "Mismatched prior memory\n");
});

test("accepts clean prose mentioning gh-aw-comment-memory and trusted bot memory in fenced or legacy format", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "review-memory-valid-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { consumer, baseSha, expectedHeadSha } =
    await createConsumerRepoFixture(root);
  const commentMemoryDir = path.join(root, "comment-memory");
  await mkdir(commentMemoryDir, { recursive: true });

  const stateBody = "# AI Review State\n\n## Baseline\n- round: 1\n";
  await writeFile(
    path.join(commentMemoryDir, "ai-review-state.md"),
    `${stateBody}\n`,
    "utf8",
  );

  let mode: "fenced" | "legacy" = "fenced";
  const api = await startGitHubApiServer(t, (req, res, baseUrl) => {
    const parsedUrl = new URL(req.url ?? "/", baseUrl);
    const page = parsedUrl.searchParams.get("page") ?? "1";
    if (page === "1") {
      respondJson(
        res,
        200,
        [
          {
            id: 101,
            html_url:
              "https://github.com/octo/consumer/pull/42#issuecomment-101",
            user: { login: "alice", type: "User" },
            body: "We enabled gh-aw-comment-memory in this repo for faster follow-ups.",
          },
        ],
        {
          link: `<${baseUrl}/repos/octo/consumer/issues/42/comments?per_page=100&page=2>; rel="next"`,
        },
      );
      return;
    }
    const botBody =
      mode === "fenced"
        ? [
            "### Comment Memory",
            "",
            "``````gh-aw-comment-memory:ai-review-state",
            stateBody.trim(),
            "``````",
            "",
            "<!-- gh-aw-agentic-workflow: AI Review, run: https://github.com/octo/consumer/actions/runs/1 -->",
          ].join("\r\n")
        : [
            "### Comment Memory",
            `<gh-aw-comment-memory id="ai-review-state">`,
            stateBody.trim(),
            "</gh-aw-comment-memory>",
            "<!-- gh-aw-agentic-workflow: AI Review, run: https://github.com/octo/consumer/actions/runs/1 -->",
          ].join("\n");
    respondJson(res, 200, [
      {
        id: 102,
        html_url: "https://github.com/octo/consumer/pull/42#issuecomment-102",
        user: { login: "github-actions[bot]", type: "Bot" },
        body: botBody,
      },
    ]);
  });

  const inputs = {
    model: undefined,
    reasoningEffort: "high",
    reviewPromptPath: "review.md",
  };
  const target = { baseSha, expectedHeadSha, prNumber: 42 };
  const commentMemory = {
    repository: "octo/consumer",
    apiBaseUrl: api.baseUrl,
    commentMemoryDir,
  };

  const fenced = await prepareReview(
    consumer,
    inputs,
    target,
    "fake-token",
    commentMemory,
  );
  assert.equal(fenced.commentMemory.scannedComments, 2);
  mode = "legacy";
  const legacy = await prepareReview(
    consumer,
    inputs,
    target,
    "fake-token",
    commentMemory,
  );
  assert.equal(legacy.commentMemory.scannedComments, 2);
});

test("rejects untrusted or unprovenanced comment-memory blocks across paginated pages before checklist staging or workspace cleanup", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "review-memory-rule-a-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const workspaceRoot = path.join(root, "workspace");
  const consumerCheckout = path.join(workspaceRoot, "consumer");
  const stagingRoot = path.join(root, "gh-aw");
  const stagingChecklistsDir = path.join(stagingRoot, "consumer-checklists");
  const hookConfigPath = path.join(
    root,
    "home",
    ".copilot",
    "hooks",
    "ai-review-guardrails.json",
  );
  const commentMemoryDir = path.join(stagingRoot, "comment-memory");

  await mkdir(path.join(workspaceRoot, ".github", "agents"), {
    recursive: true,
  });
  await mkdir(path.join(workspaceRoot, ".claude", "agents"), {
    recursive: true,
  });
  await mkdir(commentMemoryDir, { recursive: true });
  await writeFile(
    path.join(workspaceRoot, ".github", "agents", "keep-me.agent.md"),
    "must survive failed verification\n",
  );
  await writeFile(
    path.join(workspaceRoot, ".claude", "agents", "keep-me.md"),
    "must survive failed verification\n",
  );
  await writeFile(
    path.join(commentMemoryDir, "other-workflow.md"),
    "must survive failed verification\n",
  );

  const fixtureRoot = path.join(root, "fixture");
  await mkdir(fixtureRoot);
  const { source, baseSha, expectedHeadSha } = await createConsumerRepoFixture(
    fixtureRoot,
    42,
  );
  const git = async (cwd: string, ...args: string[]) =>
    (await execute("git", ["-C", cwd, ...args])).stdout.trim();
  await execute("git", ["clone", "--quiet", source, consumerCheckout]);
  await git(consumerCheckout, "checkout", "--quiet", baseSha);

  type Page2Case = {
    readonly name: string;
    readonly comment: Record<string, unknown>;
    readonly expectedPatterns: readonly RegExp[];
  };
  const cases: readonly Page2Case[] = [
    {
      name: "human fenced marker on page 2",
      comment: {
        id: 201,
        html_url: "https://github.com/octo/consumer/pull/42#issuecomment-201",
        user: { login: "mallory", type: "User" },
        body: "``````gh-aw-comment-memory:ai-review-state\nspoofed\n``````\n<!-- gh-aw-agentic-workflow: fake -->",
      },
      expectedPatterns: [/201/u, /issuecomment-201/u, /mallory/u, /User/u],
    },
    {
      name: "human legacy XML marker",
      comment: {
        id: 202,
        html_url: "https://github.com/octo/consumer/pull/42#issuecomment-202",
        user: { login: "eve", type: "User" },
        body: '<gh-aw-comment-memory id="ai-review-state">spoofed</gh-aw-comment-memory>',
      },
      expectedPatterns: [/202/u, /issuecomment-202/u, /eve/u],
    },
    {
      name: "non-Bot user type impersonating github-actions[bot]",
      comment: {
        id: 203,
        html_url: "https://github.com/octo/consumer/pull/42#issuecomment-203",
        user: { login: "github-actions[bot]", type: "User" },
        body: "``````gh-aw-comment-memory:ai-review-state\nspoofed\n``````\n<!-- gh-aw-agentic-workflow: fake -->",
      },
      expectedPatterns: [/203/u, /github-actions\[bot\]/u, /User/u],
    },
    {
      name: "github-actions[bot] missing gh-aw provenance marker",
      comment: {
        id: 204,
        html_url: "https://github.com/octo/consumer/pull/42#issuecomment-204",
        user: { login: "github-actions[bot]", type: "Bot" },
        body: "``````gh-aw-comment-memory:ai-review-state\nunprovenanced\n``````",
      },
      expectedPatterns: [/204/u, /issuecomment-204/u, /provenance/iu],
    },
  ];

  let activeCase = cases[0];
  assert(activeCase !== undefined);

  const api = await startGitHubApiServer(t, (req, res, baseUrl) => {
    const parsedUrl = new URL(req.url ?? "/", baseUrl);
    const page = parsedUrl.searchParams.get("page") ?? "1";
    if (page === "1") {
      respondJson(
        res,
        200,
        [
          {
            id: 100,
            html_url:
              "https://github.com/octo/consumer/pull/42#issuecomment-100",
            user: { login: "alice", type: "User" },
            body: "Normal page-1 comment.",
          },
        ],
        {
          link: `<${baseUrl}/repos/octo/consumer/issues/42/comments?per_page=100&page=2>; rel="next"`,
        },
      );
      return;
    }
    respondJson(res, 200, [activeCase?.comment]);
  });

  const inputs = {
    model: undefined,
    reasoningEffort: "high",
    reviewPromptPath: "review.md",
  };
  const target = { baseSha, expectedHeadSha, prNumber: 42 };
  const commentMemory = {
    repository: "octo/consumer",
    apiBaseUrl: api.baseUrl,
    commentMemoryDir,
  };
  const preparationOptions = {
    consumerChecklists: {
      checklistsPath: undefined,
      stagingChecklistsDir,
    },
    guardrails: {
      hookConfigPath,
      workspaceRoot,
    },
  };

  for (const testCase of cases) {
    activeCase = testCase;
    await assert.rejects(
      prepareReview(
        consumerCheckout,
        inputs,
        target,
        "fake-token",
        commentMemory,
        preparationOptions,
      ),
      (error: unknown) => {
        assert(error instanceof Error, testCase.name);
        for (const pattern of testCase.expectedPatterns) {
          assert.match(error.message, pattern, testCase.name);
        }
        return true;
      },
    );
    await assert.rejects(readdir(stagingChecklistsDir), { code: "ENOENT" });
    await assert.rejects(readFile(hookConfigPath, "utf8"), { code: "ENOENT" });
    assert.equal(
      await readFile(
        path.join(workspaceRoot, ".github", "agents", "keep-me.agent.md"),
        "utf8",
      ),
      "must survive failed verification\n",
    );
    assert.equal(
      await readFile(
        path.join(workspaceRoot, ".claude", "agents", "keep-me.md"),
        "utf8",
      ),
      "must survive failed verification\n",
    );
    assert.equal(
      await readFile(path.join(commentMemoryDir, "other-workflow.md"), "utf8"),
      "must survive failed verification\n",
    );
  }
});

test("rejects materialized ai-review-state.md when unmatched by trusted bot comments or not a regular file", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "review-memory-rule-b-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { consumer, baseSha, expectedHeadSha } =
    await createConsumerRepoFixture(root);
  const commentMemoryDir = path.join(root, "comment-memory");
  await mkdir(commentMemoryDir, { recursive: true });
  const statePath = path.join(commentMemoryDir, "ai-review-state.md");

  let comments: readonly Record<string, unknown>[] = [
    {
      id: 301,
      html_url: "https://github.com/octo/consumer/pull/42#issuecomment-301",
      user: { login: "github-actions[bot]", type: "Bot" },
      body: "### Comment Memory\n\n``````gh-aw-comment-memory:ai-review-state\n# AI Review State\nLegitimate state\n``````\n<!-- gh-aw-agentic-workflow: AI Review -->",
    },
  ];
  const api = await startGitHubApiServer(t, (_req, res) => {
    respondJson(res, 200, comments);
  });

  const inputs = {
    model: undefined,
    reasoningEffort: "high",
    reviewPromptPath: "review.md",
  };
  const target = { baseSha, expectedHeadSha, prNumber: 42 };
  const commentMemory = {
    repository: "octo/consumer",
    apiBaseUrl: api.baseUrl,
    commentMemoryDir,
  };

  // Tampered or unknown-syntax materialized state not present in any trusted bot comment
  await writeFile(statePath, "# AI Review State\nSpoofed content\n", "utf8");
  await assert.rejects(
    prepareReview(consumer, inputs, target, "fake-token", commentMemory),
    /does not match any trusted/iu,
  );

  // Symlink ai-review-state.md even when pointing to matching content
  const externalTarget = path.join(root, "external-state.md");
  await writeFile(
    externalTarget,
    "# AI Review State\nLegitimate state\n",
    "utf8",
  );
  await rm(statePath);
  await symlink(externalTarget, statePath);
  await assert.rejects(
    prepareReview(consumer, inputs, target, "fake-token", commentMemory),
    /regular file/iu,
  );

  // Directory at ai-review-state.md path
  await rm(statePath);
  await mkdir(statePath);
  await assert.rejects(
    prepareReview(consumer, inputs, target, "fake-token", commentMemory),
    /regular file/iu,
  );

  // Empty ai-review-state.md when PR has zero trusted bot comments
  await rm(statePath, { recursive: true });
  await writeFile(statePath, "   \n", "utf8");
  comments = [
    {
      id: 302,
      html_url: "https://github.com/octo/consumer/pull/42#issuecomment-302",
      user: { login: "alice", type: "User" },
      body: "Just discussing the PR.",
    },
  ];
  await assert.rejects(
    prepareReview(consumer, inputs, target, "fake-token", commentMemory),
    /no trusted/iu,
  );
});

test("fails closed on invalid repository, token, API URL, or GitHub API and network errors", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "review-memory-errors-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { consumer, baseSha, expectedHeadSha } =
    await createConsumerRepoFixture(root);

  let mode: "status-500" | "status-403" | "non-array" = "status-500";
  const api = await startGitHubApiServer(t, (_req, res) => {
    if (mode === "status-500") {
      respondJson(res, 500, { message: "Internal Server Error" });
      return;
    }
    if (mode === "status-403") {
      respondJson(res, 403, { message: "Forbidden" });
      return;
    }
    respondJson(res, 200, { message: "not an array" });
  });

  // Allocate and immediately close a local server to get a deterministically unreachable local URL
  const closedServer = http.createServer();
  await new Promise<void>((resolve, reject) => {
    closedServer.once("error", reject);
    closedServer.listen(0, "127.0.0.1", () => resolve());
  });
  const closedAddress = closedServer.address();
  assert(closedAddress !== null && typeof closedAddress === "object");
  const unreachableUrl = `http://127.0.0.1:${closedAddress.port}`;
  await new Promise<void>((resolve, reject) => {
    closedServer.close((error) => (error ? reject(error) : resolve()));
  });

  const inputs = {
    model: undefined,
    reasoningEffort: "high",
    reviewPromptPath: "review.md",
  };
  const target = { baseSha, expectedHeadSha, prNumber: 42 };
  const commentMemoryDir = path.join(root, "comment-memory");

  for (const badRepo of ["", "noslash", "owner/repo/extra", "owner/.."]) {
    await assert.rejects(
      prepareReview(consumer, inputs, target, "fake-token", {
        repository: badRepo,
        apiBaseUrl: api.baseUrl,
        commentMemoryDir,
      }),
      /GITHUB_REPOSITORY/u,
      `badRepo=${badRepo}`,
    );
  }

  for (const badToken of ["", "   "]) {
    await assert.rejects(
      prepareReview(consumer, inputs, target, badToken, {
        repository: "octo/consumer",
        apiBaseUrl: api.baseUrl,
        commentMemoryDir,
      }),
      /GITHUB_TOKEN/u,
      `badToken=${JSON.stringify(badToken)}`,
    );
  }

  for (const badUrl of [
    "ftp://example.com",
    "not-a-url",
    "http://127.0.0.1:8080?x=1",
  ]) {
    await assert.rejects(
      prepareReview(consumer, inputs, target, "fake-token", {
        repository: "octo/consumer",
        apiBaseUrl: badUrl,
        commentMemoryDir,
      }),
      /GITHUB_API_URL/u,
      `badUrl=${badUrl}`,
    );
  }

  mode = "status-500";
  await assert.rejects(
    prepareReview(consumer, inputs, target, "fake-token", {
      repository: "octo/consumer",
      apiBaseUrl: api.baseUrl,
      commentMemoryDir,
    }),
    /comment-memory verification failed/iu,
  );

  mode = "status-403";
  await assert.rejects(
    prepareReview(consumer, inputs, target, "fake-token", {
      repository: "octo/consumer",
      apiBaseUrl: api.baseUrl,
      commentMemoryDir,
    }),
    /comment-memory verification failed/iu,
  );

  mode = "non-array";
  await assert.rejects(
    prepareReview(consumer, inputs, target, "fake-token", {
      repository: "octo/consumer",
      apiBaseUrl: api.baseUrl,
      commentMemoryDir,
    }),
    /comment-memory verification failed|array/iu,
  );

  await assert.rejects(
    prepareReview(consumer, inputs, target, "fake-token", {
      repository: "octo/consumer",
      apiBaseUrl: unreachableUrl,
      commentMemoryDir,
    }),
    /comment-memory verification failed/iu,
  );
});

test("removes unrelated *.md files and symlinks after verification succeeds while preserving ai-review-state.md", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "review-memory-cleanup-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { consumer, baseSha, expectedHeadSha } =
    await createConsumerRepoFixture(root);
  const commentMemoryDir = path.join(root, "comment-memory");
  await mkdir(commentMemoryDir, { recursive: true });

  const stateBody = "# AI Review State\n\n## Baseline\n- round: 2\n";
  await writeFile(
    path.join(commentMemoryDir, "ai-review-state.md"),
    `${stateBody}\n`,
    "utf8",
  );
  await writeFile(
    path.join(commentMemoryDir, "aa-other-workflow.md"),
    "other workflow memory\n",
    "utf8",
  );
  await writeFile(
    path.join(commentMemoryDir, "zzz-other.md"),
    "another workflow memory\n",
    "utf8",
  );
  const externalTarget = path.join(root, "external.md");
  await writeFile(externalTarget, "must not delete symlink target\n", "utf8");
  await symlink(externalTarget, path.join(commentMemoryDir, "link-other.md"));
  await writeFile(
    path.join(commentMemoryDir, "notes.txt"),
    "non-markdown file\n",
    "utf8",
  );

  const api = await startGitHubApiServer(t, (_req, res) => {
    respondJson(res, 200, [
      {
        id: 401,
        html_url: "https://github.com/octo/consumer/pull/42#issuecomment-401",
        user: { login: "github-actions[bot]", type: "Bot" },
        body: [
          "### Comment Memory",
          "``````gh-aw-comment-memory:ai-review-state",
          stateBody.trim(),
          "``````",
          "<!-- gh-aw-agentic-workflow: AI Review -->",
        ].join("\n"),
      },
      {
        id: 402,
        html_url: "https://github.com/octo/consumer/pull/42#issuecomment-402",
        user: { login: "github-actions[bot]", type: "Bot" },
        body: [
          "### Comment Memory",
          "``````gh-aw-comment-memory:aa-other-workflow",
          "other workflow memory",
          "``````",
          "<!-- gh-aw-agentic-workflow: Other Workflow -->",
        ].join("\n"),
      },
    ]);
  });

  const inputs = {
    model: undefined,
    reasoningEffort: "high",
    reviewPromptPath: "review.md",
  };
  const target = { baseSha, expectedHeadSha, prNumber: 42 };

  const prepared = await prepareReview(consumer, inputs, target, "fake-token", {
    repository: "octo/consumer",
    apiBaseUrl: api.baseUrl,
    commentMemoryDir,
  });

  assert.deepEqual(prepared.commentMemory.removedUnrelatedFiles, [
    "aa-other-workflow.md",
    "link-other.md",
    "zzz-other.md",
  ]);
  assert.deepEqual((await readdir(commentMemoryDir)).sort(), [
    "ai-review-state.md",
    "notes.txt",
  ]);
  assert.equal(
    await readFile(path.join(commentMemoryDir, "ai-review-state.md"), "utf8"),
    `${stateBody}\n`,
  );
  assert.equal(
    await readFile(externalTarget, "utf8"),
    "must not delete symlink target\n",
  );

  // Absent commentMemoryDir succeeds cleanly as a no-op
  const absentDir = path.join(root, "does-not-exist");
  const preparedAbsent = await prepareReview(
    consumer,
    inputs,
    target,
    "fake-token",
    {
      repository: "octo/consumer",
      apiBaseUrl: api.baseUrl,
      commentMemoryDir: absentDir,
    },
  );
  assert.deepEqual(preparedAbsent.commentMemory.removedUnrelatedFiles, []);
  await assert.rejects(readdir(absentDir), { code: "ENOENT" });
});

test("computes three-dot merge-base..head diff on divergent history while reading governance and additive checklists strictly from base", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "review-divergent-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const consumerSource = path.join(root, "consumer-source");
  const workspaceRoot = path.join(root, "workspace");
  const consumerCheckout = path.join(workspaceRoot, "consumer");
  const stagingRoot = path.join(root, "gh-aw");
  const stagingChecklistsDir = path.join(stagingRoot, "consumer-checklists");
  const hookConfigPath = path.join(
    root,
    "home",
    ".copilot",
    "hooks",
    "ai-review-guardrails.json",
  );

  await mkdir(path.join(consumerSource, "custom-checklists"), {
    recursive: true,
  });
  await mkdir(path.join(consumerSource, ".github", "agents"), {
    recursive: true,
  });
  await mkdir(path.join(consumerSource, ".claude", "agents"), {
    recursive: true,
  });

  const git = async (cwd: string, ...args: string[]) =>
    (await execute("git", ["-C", cwd, ...args])).stdout.trim();

  await git(consumerSource, "init", "-q");
  await git(consumerSource, "config", "user.email", "dev@example.invalid");
  await git(consumerSource, "config", "user.name", "Consumer");
  await writeFile(path.join(consumerSource, "shared.txt"), "initial\n");
  await writeFile(
    path.join(consumerSource, "review.md"),
    "Old merge-base criteria\n",
  );
  await writeFile(
    path.join(consumerSource, ".github", "agents", "general-coder.agent.md"),
    "Unrelated coding agent in consumer repo.\n",
  );
  await writeFile(
    path.join(consumerSource, ".claude", "agents", "local-helper.md"),
    "Unrelated Claude agent in consumer repo.\n",
  );
  await writeFile(
    path.join(consumerSource, "custom-checklists", "security.md"),
    "---\nname: security\ndescription: Old merge-base security checklist.\n---\nOld merge-base security rules.\n",
  );
  await git(consumerSource, "add", ".");
  await git(consumerSource, "commit", "-qm", "fork point");
  const mergeBaseSha = await git(consumerSource, "rev-parse", "HEAD");

  // PR branch diverges from fork point: modifies candidate.ts and attempts to tamper with governance on head
  await git(consumerSource, "checkout", "-q", "-b", "pr-branch");
  await writeFile(
    path.join(consumerSource, "custom-checklists", "security.md"),
    "---\nname: security\ndescription: Untrusted head security bypass.\n---\nUNTRUSTED HEAD SECURITY BYPASS.\n",
  );
  await writeFile(
    path.join(consumerSource, "custom-checklists", "head-only.md"),
    "---\nname: head-only\ndescription: Added only on PR head.\n---\nUNTRUSTED HEAD CHECKLIST.\n",
  );
  await writeFile(
    path.join(consumerSource, "candidate.ts"),
    'throw new Error("must never be checked out or executed");\n',
  );
  await git(consumerSource, "add", ".");
  await git(consumerSource, "commit", "-qm", "pr contribution");
  const expectedHeadSha = await git(consumerSource, "rev-parse", "HEAD");
  await git(consumerSource, "update-ref", "refs/pull/42/head", expectedHeadSha);

  // Target branch advances independently after fork point: adds target-only file and updates trusted governance
  await git(consumerSource, "checkout", "-q", "-");
  await writeFile(
    path.join(consumerSource, "target-only-after-fork.ts"),
    "export const landedOnMain = true;\n",
  );
  await writeFile(
    path.join(consumerSource, "review.md"),
    "Trusted base tip criteria\n",
  );
  await writeFile(
    path.join(consumerSource, "custom-checklists", "security.md"),
    "---\nname: security\ndescription: Trusted base tip additive security checklist.\n---\nTrusted base tip security rules.\n",
  );
  await writeFile(
    path.join(consumerSource, "custom-checklists", "billing.md"),
    "---\nname: billing\ndescription: Trusted base tip billing checklist.\n---\nTrusted base tip billing rules.\n",
  );
  await git(consumerSource, "add", ".");
  await git(consumerSource, "commit", "-qm", "target branch advances");
  const baseSha = await git(consumerSource, "rev-parse", "HEAD");

  assert.notEqual(mergeBaseSha, baseSha);
  assert.notEqual(mergeBaseSha, expectedHeadSha);

  // Mirror pre-agent-steps topology: consumer base at workspaceRoot AND workspaceRoot/consumer
  await execute("git", ["clone", "--quiet", consumerSource, workspaceRoot]);
  await git(workspaceRoot, "checkout", "--quiet", baseSha);
  await execute("git", ["clone", "--quiet", consumerSource, consumerCheckout]);
  await git(consumerCheckout, "checkout", "--quiet", baseSha);

  const inputs = {
    model: undefined,
    reasoningEffort: "high",
    reviewPromptPath: "review.md",
  };
  const target = { baseSha, expectedHeadSha, prNumber: 42 };
  const api = await startGitHubApiServer(t, (_req, res) => {
    respondJson(res, 200, []);
  });
  const commentMemory = {
    repository: "octo/consumer",
    apiBaseUrl: api.baseUrl,
    commentMemoryDir: path.join(stagingRoot, "comment-memory"),
  };
  const preparationOptions = {
    consumerChecklists: {
      checklistsPath: "custom-checklists",
      stagingChecklistsDir,
    },
    guardrails: {
      hookConfigPath,
      workspaceRoot,
    },
  };

  // Mismatched head SHA must reject before staging or workspace cleanup
  await assert.rejects(
    prepareReview(
      consumerCheckout,
      inputs,
      { ...target, expectedHeadSha: baseSha },
      "fake-token",
      commentMemory,
      preparationOptions,
    ),
    /head changed/u,
  );
  await assert.rejects(readdir(stagingChecklistsDir), { code: "ENOENT" });
  assert.equal(
    await readFile(
      path.join(workspaceRoot, ".github", "agents", "general-coder.agent.md"),
      "utf8",
    ),
    "Unrelated coding agent in consumer repo.\n",
  );

  // Valid preparation computes merge-base..head diff and reads governance strictly from baseSha
  const prepared = await prepareReview(
    consumerCheckout,
    inputs,
    target,
    "fake-token",
    commentMemory,
    preparationOptions,
  );

  assert.equal(prepared.mergeBaseSha, mergeBaseSha);
  assert.match(prepared.diffSummary, new RegExp(`Base SHA: ${baseSha}`, "u"));
  assert.match(
    prepared.diffSummary,
    new RegExp(`Merge Base SHA: ${mergeBaseSha}`, "u"),
  );
  assert.match(
    prepared.diffSummary,
    new RegExp(`Head SHA: ${expectedHeadSha}`, "u"),
  );
  assert.match(
    prepared.diffSummary,
    new RegExp(`Comparison: ${mergeBaseSha}\\.\\.${expectedHeadSha}`, "u"),
  );
  // PR contribution appears; post-fork target-branch commit does NOT appear as phantom diff
  assert.match(prepared.diffSummary, /candidate\.ts/u);
  assert.match(prepared.diffSummary, /custom-checklists\/head-only\.md/u);
  assert.doesNotMatch(prepared.diffSummary, /target-only-after-fork\.ts/u);
  assert.doesNotMatch(prepared.diffSummary, /custom-checklists\/billing\.md/u);

  // Governance prompt & additive checklists come from baseSha (NOT mergeBaseSha and NOT headSha)
  assert.equal(prepared.reviewPrompt?.content, "Trusted base tip criteria\n");
  assert.match(
    prepared.repositoryReviewPrompt,
    /^Trusted base tip criteria\n\n## Additional consumer review checklists/u,
  );
  assert.match(prepared.repositoryReviewPrompt, /`consumer:billing`/u);
  assert.match(prepared.repositoryReviewPrompt, /`consumer:security`/u);
  assert.match(
    prepared.repositoryReviewPrompt,
    /Trusted base tip additive security checklist\./u,
  );
  assert.doesNotMatch(prepared.repositoryReviewPrompt, /Old merge-base/u);
  assert.doesNotMatch(prepared.repositoryReviewPrompt, /UNTRUSTED HEAD/u);

  assert.ok(prepared.consumerChecklists !== null);
  assert.deepEqual(
    prepared.consumerChecklists.checklists.map((item) => ({
      id: item.id,
      displayId: item.displayId,
    })),
    [
      { id: "billing", displayId: "consumer:billing" },
      { id: "security", displayId: "consumer:security" },
    ],
  );
  assert.deepEqual((await readdir(stagingChecklistsDir)).sort(), [
    "billing.md",
    "security.md",
  ]);
  const stagedSecurity = await readFile(
    path.join(stagingChecklistsDir, "security.md"),
    "utf8",
  );
  assert.equal(stagedSecurity, "Trusted base tip security rules.\n");

  // Head objects exist in git object database while consumer working tree stays clean at baseSha
  assert.equal(await git(consumerCheckout, "rev-parse", "HEAD"), baseSha);
  assert.equal(await git(consumerCheckout, "status", "--porcelain"), "");
  assert.match(
    await git(
      consumerCheckout,
      "show",
      `${expectedHeadSha}:custom-checklists/head-only.md`,
    ),
    /UNTRUSTED HEAD CHECKLIST/u,
  );
  await assert.rejects(readFile(path.join(consumerCheckout, "candidate.ts")), {
    code: "ENOENT",
  });
  await assert.rejects(
    readFile(path.join(consumerCheckout, "custom-checklists", "head-only.md")),
    { code: "ENOENT" },
  );

  // Root workspace unrelated agents removed; consumer checkout agents untouched
  await assert.rejects(readdir(path.join(workspaceRoot, ".github", "agents")), {
    code: "ENOENT",
  });
  await assert.rejects(readdir(path.join(workspaceRoot, ".claude", "agents")), {
    code: "ENOENT",
  });
  assert.equal(
    await readFile(
      path.join(
        consumerCheckout,
        ".github",
        "agents",
        "general-coder.agent.md",
      ),
      "utf8",
    ),
    "Unrelated coding agent in consumer repo.\n",
  );
});

test("fails closed when base and head share no common ancestor (orphan history)", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "review-orphan-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const source = path.join(root, "source");
  const consumer = path.join(root, "consumer");
  await mkdir(source);
  const git = async (cwd: string, ...args: string[]) =>
    (await execute("git", ["-C", cwd, ...args])).stdout.trim();

  await git(source, "init", "-q");
  await git(source, "config", "user.email", "test@example.invalid");
  await git(source, "config", "user.name", "Test");
  await writeFile(path.join(source, "base.txt"), "base history\n");
  await git(source, "add", ".");
  await git(source, "commit", "-qm", "base root");
  const baseSha = await git(source, "rev-parse", "HEAD");

  // Create unrelated orphan history for PR head
  await git(source, "checkout", "--quiet", "--orphan", "orphan-pr");
  await git(source, "rm", "-rfq", ".");
  await writeFile(path.join(source, "orphan.txt"), "unrelated root\n");
  await git(source, "add", ".");
  await git(source, "commit", "-qm", "orphan root");
  const expectedHeadSha = await git(source, "rev-parse", "HEAD");
  await git(source, "update-ref", "refs/pull/15/head", expectedHeadSha);

  await execute("git", ["clone", "--quiet", source, consumer]);
  await git(consumer, "checkout", "--quiet", baseSha);

  const api = await startGitHubApiServer(t, (_req, res) => {
    respondJson(res, 200, []);
  });

  await assert.rejects(
    prepareReview(
      consumer,
      {
        model: undefined,
        reasoningEffort: "high",
        reviewPromptPath: undefined,
      },
      { baseSha, expectedHeadSha, prNumber: 15 },
      "fake-token",
      {
        repository: "octo/consumer",
        apiBaseUrl: api.baseUrl,
        commentMemoryDir: path.join(root, "comment-memory"),
      },
    ),
    /merge-base|common ancestor/iu,
  );
  assert.equal(api.requests.length, 0);
});

test("diff summary handles empty tree differences cleanly without relying on moving refs", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "review-empty-diff-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, "source");
  const consumer = path.join(root, "consumer");
  await mkdir(source);
  const git = async (cwd: string, ...args: string[]) =>
    (await execute("git", ["-C", cwd, ...args])).stdout.trim();

  await git(source, "init", "-q");
  await git(source, "config", "user.email", "test@example.invalid");
  await git(source, "config", "user.name", "Test");
  await writeFile(path.join(source, "a.txt"), "same\n");
  await git(source, "add", ".");
  await git(source, "commit", "-qm", "base");
  const baseSha = await git(source, "rev-parse", "HEAD");
  await git(source, "commit", "--allow-empty", "-qm", "empty pr commit");
  const expectedHeadSha = await git(source, "rev-parse", "HEAD");
  await git(source, "update-ref", "refs/pull/9/head", expectedHeadSha);

  await execute("git", ["clone", "--quiet", source, consumer]);
  await git(consumer, "checkout", "--quiet", baseSha);

  const api = await startGitHubApiServer(t, (_req, res) => {
    respondJson(res, 200, []);
  });
  const prepared = await prepareReview(
    consumer,
    {
      model: undefined,
      reasoningEffort: "high",
      reviewPromptPath: undefined,
    },
    { baseSha, expectedHeadSha, prNumber: 9 },
    "fake-token",
    {
      repository: "octo/consumer",
      apiBaseUrl: api.baseUrl,
      commentMemoryDir: path.join(root, "comment-memory"),
    },
  );
  assert.match(prepared.diffSummary, /\(no file changes\)/u);
});

test("sibling consumer and workflow checkouts preserve a consumer's tracked workflow/ prompt", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "review-workflow-path-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, "source");
  const workspace = path.join(root, "workspace");
  const consumer = path.join(workspace, "consumer");
  const workflowTooling = path.join(workspace, "workflow");
  await mkdir(source, { recursive: true });
  await mkdir(workflowTooling, { recursive: true });
  const git = async (cwd: string, ...args: string[]) =>
    (await execute("git", ["-C", cwd, ...args])).stdout.trim();

  await git(source, "init", "-q");
  await git(source, "config", "user.email", "test@example.invalid");
  await git(source, "config", "user.name", "Test");
  await mkdir(path.join(source, "workflow"), { recursive: true });
  await writeFile(
    path.join(source, "workflow", "review.md"),
    "Consumer workflow prompt from base\n",
  );
  await git(source, "add", ".");
  await git(source, "commit", "-qm", "base");
  const baseSha = await git(source, "rev-parse", "HEAD");
  await writeFile(
    path.join(source, "workflow", "review.md"),
    "Untrusted head change\n",
  );
  await git(source, "add", ".");
  await git(source, "commit", "-qm", "head");
  const expectedHeadSha = await git(source, "rev-parse", "HEAD");
  await git(source, "update-ref", "refs/pull/42/head", expectedHeadSha);

  await execute("git", ["clone", "--quiet", source, consumer]);
  await git(consumer, "checkout", "--quiet", baseSha);
  await writeFile(
    path.join(workflowTooling, "review.md"),
    "Central tooling decoy file\n",
  );

  const prepared = await prepareReview(
    consumer,
    {
      model: undefined,
      reasoningEffort: "high",
      reviewPromptPath: "workflow/review.md",
    },
    { baseSha, expectedHeadSha, prNumber: 42 },
    "fake-token",
    { repository: "octo/consumer" },
    {
      skipCommentMemory: true,
      guardrails: {
        hookConfigPath: path.join(root, "hooks", "guard.json"),
        workspaceRoot: workspace,
      },
    },
  );
  assert.equal(
    prepared.repositoryReviewPrompt,
    "Consumer workflow prompt from base\n",
  );
  assert.equal(
    await readFile(path.join(consumer, "workflow", "review.md"), "utf8"),
    "Consumer workflow prompt from base\n",
  );
  assert.equal(await git(consumer, "status", "--porcelain"), "");
});
