import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  loadRepositoryReviewConfig,
  prepareDispatch,
} from "./lib/repository-review-config.ts";

const repo = "owner/repo";
const baseSha = "a".repeat(40);
const headSha = "b".repeat(40);
const execute = promisify(execFile);
const entrypoint = fileURLToPath(
  new URL("./prepare-dispatch.ts", import.meta.url),
);

async function github(
  t: test.TestContext,
  options: {
    config?: string | null;
    pull?: unknown;
    pullStatus?: number;
    configStatus?: number;
    rawConfig?: unknown;
  } = {},
) {
  const requests: string[] = [];
  const headers: Record<string, string | undefined> = {};
  const server = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    headers[request.url ?? ""] = request.headers.authorization;
    if (request.url === "/repos/owner/repo/pulls/17") {
      response.setHeader("content-type", "application/json");
      response.statusCode = options.pullStatus ?? 200;
      response.end(
        JSON.stringify(
          options.pull !== undefined
            ? options.pull
            : options.pullStatus
              ? { message: "Unavailable" }
              : { state: "open", draft: false, head: { sha: headSha } },
        ),
      );
      return;
    }
    if (
      request.url ===
      `/repos/owner/repo/contents/.github/ai-review.yml?ref=${baseSha}`
    ) {
      response.setHeader("content-type", "application/json");
      if (options.configStatus !== undefined) {
        response.statusCode = options.configStatus;
        response.end(JSON.stringify({ message: "Unavailable" }));
      } else if (options.config === undefined || options.config === null) {
        if (options.rawConfig !== undefined) {
          response.end(JSON.stringify(options.rawConfig));
        } else {
          response.statusCode = 404;
          response.end(JSON.stringify({ message: "Not Found" }));
        }
      } else {
        response.end(
          JSON.stringify({
            type: "file",
            encoding: "base64",
            content: Buffer.from(options.config).toString("base64"),
          }),
        );
      }
      return;
    }
    response.statusCode = 500;
    response.end(JSON.stringify({ message: "Unexpected fake GitHub request" }));
  });
  server.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  t.after(
    () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  );
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  return {
    requests,
    headers,
    apiBaseUrl: `http://127.0.0.1:${address.port}`,
  };
}

function input(apiBaseUrl: string) {
  return {
    repo,
    prNumber: 17,
    baseSha,
    headSha,
    token: "test-token",
    apiBaseUrl,
  };
}

test("an absent base configuration resolves upstream defaults and prefers DeepSeek", async (t) => {
  const api = await github(t);
  const result = await prepareDispatch({
    repo,
    prNumber: 17,
    baseSha,
    headSha,
    token: "test-token",
    apiBaseUrl: api.apiBaseUrl,
    deepseekApiKey: "deepseek",
    tavilyApiKey: "tavily",
  });

  assert.deepEqual(result, {
    state: "ready",
    repo,
    pr_number: 17,
    base_sha: baseSha,
    head_sha: headSha,
    model: "gpt-6.1-sol",
    reasoning_effort: "xhigh",
    review_prompt_path: "",
    checklists_path: "",
    network_allowed: "",
    search_backend: "deepseek-web",
    force_full: false,
    error: "",
    error_code: "",
    error_field: "",
    stale_reason: "",
    reason: "",
  });
  assert.deepEqual(api.requests, [
    "GET /repos/owner/repo/pulls/17",
    `GET /repos/owner/repo/contents/.github/ai-review.yml?ref=${baseSha}`,
  ]);
  assert.equal(api.headers["/repos/owner/repo/pulls/17"], "token test-token");
});

test("the CLI emits ready JSON and GITHUB_OUTPUT with the same values", async (t) => {
  const api = await github(t);
  await mkdir(".cache", { recursive: true });
  const directory = await mkdtemp(path.join(".cache", "prepare-dispatch-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const output = path.join(directory, "github-output");
  await writeFile(output, "");
  const { stdout } = await execute(
    process.execPath,
    [
      entrypoint,
      "--repo",
      repo,
      "--pr-number",
      "17",
      "--base-sha",
      baseSha,
      "--head-sha",
      headSha,
      "--force-full",
    ],
    {
      env: {
        ...process.env,
        GITHUB_TOKEN: "test-token",
        GITHUB_API_URL: api.apiBaseUrl,
        GITHUB_OUTPUT: output,
        DEEPSEEK_API_KEY: "",
        TAVILY_API_KEY: "tavily",
      },
    },
  );
  const result = JSON.parse(stdout);
  assert.equal(result.state, "ready");
  assert.equal(result.search_backend, "tavily");
  assert.equal(result.force_full, true);
  const githubOutput = await readFile(output, "utf8");
  assert.match(githubOutput, /^state=ready\n/mu);
  assert.match(githubOutput, /^search_backend=tavily\n/mu);
  assert.match(githubOutput, /^force_full=true\n/mu);
  assert.match(githubOutput, /^pr_number=17\n/mu);
});

test("declared base fields override only themselves and normalize network additions", async (t) => {
  const api = await github(t, {
    config:
      "model: custom-model\nreasoning_effort: low\nreview_prompt_path: docs/review.markdown\nchecklists_path: docs/checklists\nnetwork_allowed: [ github.com, ' npm, nodejs.org ', '']\n",
  });
  const result = await prepareDispatch({
    ...input(api.apiBaseUrl),
    deepseekApiKey: " ",
    tavilyApiKey: "tavily",
    forceFull: true,
  });
  assert.equal(result.state, "ready");
  assert.equal(result.model, "custom-model");
  assert.equal(result.reasoning_effort, "low");
  assert.equal(result.review_prompt_path, "docs/review.markdown");
  assert.equal(result.checklists_path, "docs/checklists");
  assert.equal(result.network_allowed, "github.com,npm,nodejs.org");
  assert.equal(result.search_backend, "tavily");
  assert.equal(result.force_full, true);
});

test("a single declared field preserves the other defaults and network strings are trimmed", async (t) => {
  const api = await github(t, {
    config: "network_allowed: ' github.com, npm , , nodejs.org '\n",
  });
  const result = await prepareDispatch({
    ...input(api.apiBaseUrl),
    deepseekApiKey: "deepseek",
  });
  assert.equal(result.state, "ready");
  assert.equal(result.model, "gpt-6.1-sol");
  assert.equal(result.reasoning_effort, "xhigh");
  assert.equal(result.network_allowed, "github.com,npm,nodejs.org");
});

test("the public configuration loader pins a supplied base and merges only declared values", async (t) => {
  const api = await github(t, {
    config: "enabled: false\nnetwork_allowed: []",
  });
  const result = await loadRepositoryReviewConfig({
    repo,
    baseSha,
    token: "test-token",
    apiBaseUrl: api.apiBaseUrl,
  });
  assert.deepEqual(result, {
    enabled: false,
    model: "gpt-6.1-sol",
    reasoning_effort: "xhigh",
    review_prompt_path: "",
    checklists_path: "",
    network_allowed: "",
  });
  assert.deepEqual(api.requests, [
    `GET /repos/owner/repo/contents/.github/ai-review.yml?ref=${baseSha}`,
  ]);
});

test("closed, draft, and advanced pull requests are distinct clean stale skips without reading config", async (t) => {
  for (const [pull, staleReason] of [
    [{ state: "closed", draft: false, head: { sha: headSha } }, "closed"],
    [{ state: "open", draft: true, head: { sha: headSha } }, "draft"],
    [
      { state: "open", draft: false, head: { sha: "c".repeat(40) } },
      "head-mismatch",
    ],
  ] as const) {
    const api = await github(t, { pull, configStatus: 500 });
    const result = await prepareDispatch(input(api.apiBaseUrl));
    assert.equal(result.state, "stale");
    assert.equal(result.stale_reason, staleReason);
    assert.notEqual(result.reason, "");
    assert.equal(result.error, "");
    assert.deepEqual(api.requests, ["GET /repos/owner/repo/pulls/17"]);
  }
});

test("disabled configuration skips search requirements and keeps declared overrides", async (t) => {
  const api = await github(t, {
    config: "enabled: false\nmodel: repository-model\n",
  });
  const result = await prepareDispatch(input(api.apiBaseUrl));
  assert.equal(result.state, "disabled");
  assert.equal(result.model, "repository-model");
  assert.equal(result.reasoning_effort, "xhigh");
  assert.equal(result.search_backend, "");
  assert.equal(result.error, "");
  assert.match(result.reason, /enabled: false/u);
});

test("invalid configuration names the field and is never mistaken for absence or disabled", async (t) => {
  for (const [config, field, remediation] of [
    ["unexpected: true", "unexpected", /remove it/u],
    ["model: [not, a, string]", "model", /non-empty string/u],
    ["enabled: 'false'", "enabled", /boolean/u],
    [
      "reasoning_effort: turbo",
      "reasoning_effort",
      /none, minimal, low, medium, high, xhigh, max/u,
    ],
    [
      "review_prompt_path: /etc/prompt.md",
      "review_prompt_path",
      /within the repository root/u,
    ],
    [
      "review_prompt_path: ../prompt.md",
      "review_prompt_path",
      /within the repository root/u,
    ],
    [
      "review_prompt_path: 'C:\\outside.md'",
      "review_prompt_path",
      /within the repository root/u,
    ],
    [
      "review_prompt_path: docs/prompt.txt",
      "review_prompt_path",
      /\.md or \.markdown/u,
    ],
    [
      "checklists_path: 'a/../../outside'",
      "checklists_path",
      /within the repository root/u,
    ],
    [
      "network_allowed: [github.com, 3]",
      "network_allowed",
      /array of strings/u,
    ],
    ["network_allowed: false", "network_allowed", /comma-separated string/u],
    ["[]", "root", /YAML mapping/u],
    ["", "root", /YAML mapping/u],
    ["model: [", "YAML", /Fix the YAML syntax/u],
    ["model: a\nmodel: b", "YAML", /unique/u],
    ["enabled: false\nmodel: null", "model", /non-empty string/u],
  ] as const) {
    const api = await github(t, { config });
    const result = await prepareDispatch({
      ...input(api.apiBaseUrl),
      deepseekApiKey: "deepseek",
    });
    assert.equal(result.state, "error");
    assert.equal(result.error_code, "invalid-config");
    assert.equal(result.error_field, field);
    assert.match(result.error, remediation);
  }
});

test("GitHub PR and config API failures are errors, not stale skips or defaults", async (t) => {
  const prApi = await github(t, { pullStatus: 503 });
  const prResult = await prepareDispatch(input(prApi.apiBaseUrl));
  assert.equal(prResult.state, "error");
  assert.equal(prResult.error_code, "github-api-error");
  assert.match(prResult.error, /HTTP 503/u);
  assert.equal(prApi.requests.length, 1);

  const configApi = await github(t, { configStatus: 403 });
  const configResult = await prepareDispatch(input(configApi.apiBaseUrl));
  assert.equal(configResult.state, "error");
  assert.equal(configResult.error_code, "github-api-error");
  assert.match(configResult.error, /HTTP 403/u);
});

test("missing search secrets fail only when the review is enabled", async (t) => {
  const api = await github(t);
  const result = await prepareDispatch({
    ...input(api.apiBaseUrl),
    deepseekApiKey: " ",
    tavilyApiKey: "",
  });
  assert.equal(result.state, "error");
  assert.equal(result.error_code, "missing-search-secret");
  assert.equal(result.error_field, "search_backend");
  assert.match(result.error, /DEEPSEEK_API_KEY.*TAVILY_API_KEY/u);
});

test("the CLI preserves stale and disabled states as successful exits and exact errors as failures", async (t) => {
  for (const [options, state, expectedCode] of [
    [{ pull: { state: "open", draft: true } }, "stale", 0],
    [{ config: "enabled: false" }, "disabled", 0],
    [{ config: "model: [" }, "error", 1],
  ] as const) {
    const api = await github(t, options);
    await mkdir(".cache", { recursive: true });
    const directory = await mkdtemp(path.join(".cache", "prepare-dispatch-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const output = path.join(directory, "github-output");
    const env = {
      ...process.env,
      AI_REVIEW_REPO: repo,
      AI_REVIEW_PR_NUMBER: "17",
      AI_REVIEW_BASE_SHA: baseSha,
      AI_REVIEW_HEAD_SHA: headSha,
      GITHUB_TOKEN: "test-token",
      GITHUB_API_URL: api.apiBaseUrl,
      GITHUB_OUTPUT: output,
      DEEPSEEK_API_KEY: "",
      TAVILY_API_KEY: "",
    };
    const execution = execute(process.execPath, [entrypoint], { env });
    const observed = await execution.then(
      (value) => ({ code: 0, stdout: value.stdout }),
      (error: unknown) => {
        assert.ok(
          error instanceof Error && "code" in error && "stdout" in error,
        );
        assert.equal(typeof error.stdout, "string");
        return { code: error.code, stdout: String(error.stdout) };
      },
    );
    assert.equal(observed.code, expectedCode);
    const result = JSON.parse(observed.stdout);
    assert.equal(result.state, state);
    const githubOutput = await readFile(output, "utf8");
    assert.ok(githubOutput.includes(`state=${state}\n`));
    if (state === "error") {
      assert.equal(result.error_code, "invalid-config");
      assert.equal(result.error_field, "YAML");
      assert.ok(
        githubOutput.includes(
          `error<<AI_REVIEW_VALUE\n${result.error}\nAI_REVIEW_VALUE\n`,
        ),
      );
    }
  }
});
