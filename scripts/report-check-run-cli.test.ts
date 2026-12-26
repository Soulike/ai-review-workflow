import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import http from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  DispatchError,
  parseRepositoryReviewConfig,
} from "./lib/repository-review-config.ts";

const execute = promisify(execFile);
const entrypoint = fileURLToPath(
  new URL("./report-check-run.ts", import.meta.url),
);
const detailsUrl =
  "https://github.com/Soulike/ai-review-workflow/actions/runs/123";

type RecordedRequest = {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: unknown;
};

async function fakeGitHub(
  t: test.TestContext,
  reply:
    | number
    | ((request: RecordedRequest) => { status: number; body: unknown }) = 200,
): Promise<{
  url: string;
  requests: RecordedRequest[];
}> {
  const requests: RecordedRequest[] = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const recorded = {
        method: request.method ?? "",
        url: request.url ?? "",
        headers: request.headers,
        body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "null"),
      };
      requests.push(recorded);
      const result =
        typeof reply === "number"
          ? {
              status: reply,
              body: reply === 200 ? { id: 456 } : { message: "Not Found" },
            }
          : reply(recorded);
      response.writeHead(result.status, { "content-type": "application/json" });
      response.end(JSON.stringify(result.body));
    });
  });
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
  return { url: `http://127.0.0.1:${address.port}`, requests };
}

function run(
  api: string,
  args: string[],
  token = "installation-token",
  env: NodeJS.ProcessEnv = {},
) {
  return execute(process.execPath, [entrypoint, ...args], {
    env: {
      ...process.env,
      GITHUB_API_URL: api,
      AI_REVIEW_TOKEN: token,
      AI_REVIEW_PROGRESS_ENABLED: "false",
      ...env,
    },
  });
}

const baseArgs = [
  "--repo",
  "octo/repo",
  "--check-run-id",
  "456",
  "--details-url",
  detailsUrl,
  "--mode",
  "incremental",
  "--model",
  "gpt-6.1-sol",
];

const progressEnv = {
  GH_TOKEN: "central-token",
  GITHUB_REPOSITORY: "Soulike/ai-review-workflow",
  GITHUB_RUN_ID: "123",
  GITHUB_RUN_ATTEMPT: "2",
  AI_REVIEW_PROGRESS_ENABLED: "true",
  AI_REVIEW_PROGRESS_JOB: "sync_progress",
  AI_REVIEW_REPORT_JOB: "report_check_run",
};

test("reports an approved review to the pinned Check Run with public Actions details and gate guidance", async (t) => {
  const api = await fakeGitHub(t);
  const { stdout } = await run(api.url, [
    ...baseArgs,
    "--state",
    "ready",
    "--verdict",
    "approved",
  ]);
  assert.match(stdout, /456/u);
  assert.equal(api.requests.length, 1);
  const request = api.requests[0];
  assert.ok(request);
  assert.equal(request.method, "PATCH");
  assert.equal(request.url, "/repos/octo/repo/check-runs/456");
  assert.match(
    request.headers.authorization ?? "",
    /^(?:bearer|token) installation-token$/iu,
  );
  assert.match(request.headers.accept ?? "", /application\/vnd\.github/u);
  assert.deepEqual(request.body, {
    status: "completed",
    conclusion: "success",
    details_url: detailsUrl,
    output: {
      title: "AI Review: approved",
      summary:
        "[Open central Actions run](https://github.com/Soulike/ai-review-workflow/actions/runs/123)\n\nMode: incremental\nModel: gpt-6.1-sol\nVerdict: approved\nNext action: Merge once human approval and candidate CI pass.",
    },
  });
});

test("attaches final raw job timings before the terminal update without deriving the verdict from optional jobs", async (t) => {
  const api = await fakeGitHub(t, (request) => {
    if (request.method === "GET") {
      return {
        status: 200,
        body: {
          total_count: 1,
          jobs: [
            {
              name: "Engine / optional diagnostics",
              html_url: `${detailsUrl}/job/789`,
              status: "completed",
              conclusion: "failure",
              started_at: "2026-01-02T03:04:00Z",
              completed_at: "2026-01-02T03:05:30Z",
              steps: [],
            },
          ],
        },
      };
    }
    return { status: 200, body: { id: 456 } };
  });

  await run(
    api.url,
    [...baseArgs, "--state", "ready", "--verdict", "approved"],
    "installation-token",
    progressEnv,
  );

  assert.deepEqual(
    api.requests.map(({ method, url }) => [method, url]),
    [
      [
        "GET",
        "/repos/Soulike/ai-review-workflow/actions/runs/123/attempts/2/jobs?per_page=100",
      ],
      ["PATCH", "/repos/octo/repo/check-runs/456"],
    ],
  );
  const [lookup, update] = api.requests;
  assert.ok(lookup && update);
  assert.match(lookup.headers.authorization ?? "", /central-token/u);
  assert.match(update.headers.authorization ?? "", /installation-token/u);
  assert.ok(
    update.body !== null &&
      typeof update.body === "object" &&
      "conclusion" in update.body &&
      "output" in update.body,
  );
  assert.equal(update.body.conclusion, "success");
  assert.ok(
    update.body.output !== null &&
      typeof update.body.output === "object" &&
      "text" in update.body.output,
  );
  assert.equal(
    update.body.output.text,
    `| Job | Status / conclusion | Elapsed | Step |\n| --- | --- | --- | --- |\n| [Engine / optional diagnostics](${detailsUrl}/job/789) | failure | 1m 30s |  |`,
  );
  assert.ok("summary" in update.body.output);
  assert.doesNotMatch(String(update.body.output.summary), /^Failed:/mu);
});

test("surfaces raw failed jobs and steps in both summary and table on engine failure and degrades cleanly on lookup failure", async (t) => {
  const api = await fakeGitHub(t, (request) => {
    if (request.method === "GET") {
      return {
        status: 200,
        body: {
          total_count: 2,
          jobs: [
            {
              name: "Engine (DeepSeek Web MCP) / agent",
              html_url: `${detailsUrl}/job/101`,
              status: "completed",
              conclusion: "failure",
              started_at: "2026-01-02T03:04:00Z",
              completed_at: "2026-01-02T03:05:00Z",
              steps: [
                {
                  name: "Verify comment-memory origin",
                  status: "completed",
                  conclusion: "failure",
                },
              ],
            },
            {
              name: "Engine (DeepSeek Web MCP) / AI review gate",
              html_url: `${detailsUrl}/job/102`,
              status: "completed",
              conclusion: "failure",
              started_at: "2026-01-02T03:05:00Z",
              completed_at: "2026-01-02T03:05:05Z",
              steps: [
                {
                  name: "Require completed review stages",
                  status: "completed",
                  conclusion: "failure",
                },
              ],
            },
          ],
        },
      };
    }
    return { status: 200, body: { id: 456 } };
  });

  await run(
    api.url,
    [...baseArgs, "--state", "error", "--error-code", "engine"],
    "installation-token",
    progressEnv,
  );

  const patch = api.requests.at(-1);
  assert.ok(patch && patch.method === "PATCH");
  assert.ok(
    patch.body !== null &&
      typeof patch.body === "object" &&
      "output" in patch.body &&
      patch.body.output !== null &&
      typeof patch.body.output === "object" &&
      "summary" in patch.body.output &&
      "text" in patch.body.output,
  );
  assert.match(
    String(patch.body.output.summary),
    /Failed: Engine \(DeepSeek Web MCP\) \/ agent \(Verify comment-memory origin\); Engine \(DeepSeek Web MCP\) \/ AI review gate \(Require completed review stages\)/u,
  );
  assert.match(
    String(patch.body.output.text),
    /\| failure \| 1m 0s \| Verify comment-memory origin \|/u,
  );

  const unavailable = await fakeGitHub(t, (request) =>
    request.method === "GET"
      ? { status: 503, body: { message: "Unavailable" } }
      : { status: 200, body: { id: 456 } },
  );
  const degraded = await run(
    unavailable.url,
    [...baseArgs, "--state", "error", "--error-code", "engine"],
    "installation-token",
    progressEnv,
  );
  assert.match(degraded.stderr, /::warning::.*HTTP 503/u);
  const fallbackPatch = unavailable.requests.at(-1);
  assert.ok(
    fallbackPatch &&
      fallbackPatch.method === "PATCH" &&
      fallbackPatch.body !== null &&
      typeof fallbackPatch.body === "object" &&
      "output" in fallbackPatch.body &&
      fallbackPatch.body.output !== null &&
      typeof fallbackPatch.body.output === "object" &&
      "summary" in fallbackPatch.body.output,
  );
  assert.doesNotMatch(String(fallbackPatch.body.output.summary), /^Failed:/mu);
  assert.ok(!("text" in fallbackPatch.body.output));
});

test("warns about an unavailable jobs API without replacing the real blocking verdict or leaking API diagnostics", async (t) => {
  const api = await fakeGitHub(t, (request) =>
    request.method === "GET"
      ? {
          status: 403,
          body: { message: "private-server-detail central-token" },
        }
      : { status: 200, body: { id: 456 } },
  );

  const result = await run(
    api.url,
    [...baseArgs, "--state", "ready", "--verdict", "needs-change"],
    "installation-token",
    progressEnv,
  );

  assert.match(result.stderr, /::warning::.*HTTP 403.*omitting optional/u);
  assert.doesNotMatch(
    result.stderr,
    /private-server-detail|central-token|installation-token/u,
  );
  assert.equal(api.requests.length, 2);
  const update = api.requests.at(-1);
  assert.ok(update && update.method === "PATCH");
  assert.ok(
    update.body !== null &&
      typeof update.body === "object" &&
      "conclusion" in update.body &&
      "output" in update.body,
  );
  assert.equal(update.body.conclusion, "failure");
  assert.ok(
    update.body.output !== null &&
      typeof update.body.output === "object" &&
      "title" in update.body.output,
  );
  assert.equal(update.body.output.title, "AI Review: changes required");
  assert.ok(!("text" in update.body.output));
});

test("still reports the terminal outcome when optional progress configuration is incomplete", async (t) => {
  const api = await fakeGitHub(t);

  const result = await run(
    api.url,
    [...baseArgs, "--state", "ready", "--verdict", "approved"],
    "installation-token",
    { ...progressEnv, GITHUB_RUN_ATTEMPT: "" },
  );

  assert.match(
    result.stderr,
    /::warning::Could not initialize optional review progress/u,
  );
  assert.equal(api.requests.length, 1);
  const update = api.requests[0];
  assert.ok(update && update.method === "PATCH");
  assert.ok(
    update.body !== null &&
      typeof update.body === "object" &&
      "conclusion" in update.body &&
      "output" in update.body,
  );
  assert.equal(update.body.conclusion, "success");
  assert.ok(
    update.body.output !== null && typeof update.body.output === "object",
  );
  assert.ok(!("text" in update.body.output));
});

test("surfaces the exact validation failure, including an unknown field named token, without exposing credential values", async (t) => {
  const api = await fakeGitHub(t);
  await run(api.url, [
    ...baseArgs,
    "--state",
    "error",
    "--error-code",
    "invalid-config",
    "--error-field",
    "token",
    "--error",
    'Unknown key "token".',
  ]);
  const request = api.requests[0];
  assert.ok(request);
  assert.deepEqual(request.body, {
    status: "completed",
    conclusion: "failure",
    details_url: detailsUrl,
    output: {
      title: "AI Review: invalid repository review configuration",
      summary:
        '[Open central Actions run](https://github.com/Soulike/ai-review-workflow/actions/runs/123)\n\nMode: incremental\nModel: gpt-6.1-sol\nFailure: repository review configuration validation failed. Invalid field: token; Unknown key "token".\nNext action: Fix the repository review configuration on the default branch (base), then click Re-run or push a commit.',
    },
  });
});

test("reports a whitespace-containing unknown configuration field from preparation to the Check Run", async (t) => {
  const api = await fakeGitHub(t);
  let diagnostic: DispatchError | undefined;
  try {
    parseRepositoryReviewConfig("reasoning effort: high");
  } catch (error) {
    assert.ok(error instanceof DispatchError);
    diagnostic = error;
  }
  assert.ok(diagnostic);
  assert.equal(diagnostic.field, "reasoning effort");
  await run(api.url, [
    ...baseArgs,
    "--state",
    "error",
    "--error-code",
    diagnostic.code,
    "--error-field",
    diagnostic.field,
    "--error",
    diagnostic.message,
  ]);
  assert.equal(api.requests.length, 1);
  const request = api.requests[0];
  assert.ok(
    request &&
      typeof request.body === "object" &&
      request.body !== null &&
      "output" in request.body,
  );
  assert.ok(
    typeof request.body.output === "object" &&
      request.body.output !== null &&
      "summary" in request.body.output,
  );
  assert.match(
    String(request.body.output.summary),
    /Invalid field: reasoning effort; reasoning effort in \.github\/ai-review\.yml: unknown field/u,
  );
});

test("reports a safe generic configuration failure when no diagnostic field is available", async (t) => {
  const api = await fakeGitHub(t);
  await run(api.url, [
    ...baseArgs,
    "--state",
    "error",
    "--error-code",
    "invalid-config",
  ]);
  const request = api.requests[0];
  assert.ok(
    request &&
      typeof request.body === "object" &&
      request.body !== null &&
      "output" in request.body,
  );
  assert.ok(
    typeof request.body.output === "object" &&
      request.body.output !== null &&
      "summary" in request.body.output,
  );
  assert.match(
    String(request.body.output.summary),
    /Invalid field: configuration; validation failed/u,
  );
});

test("fails closed rather than publishing a ready verdict when an explicit failure is also supplied", async (t) => {
  const api = await fakeGitHub(t);
  await assert.rejects(
    run(api.url, [
      ...baseArgs,
      "--state",
      "ready",
      "--verdict",
      "approved",
      "--error-code",
      "engine",
    ]),
    (error: unknown) => {
      assert.ok(error instanceof Error && "stderr" in error);
      assert.match(
        String(error.stderr),
        /ready state cannot also carry a failure/u,
      );
      return true;
    },
  );
  assert.equal(api.requests.length, 0);
});

test("does not use the central Actions repository as a fallback consumer target", async (t) => {
  const api = await fakeGitHub(t);
  await assert.rejects(
    execute(
      process.execPath,
      [
        entrypoint,
        "--check-run-id",
        "456",
        "--state",
        "disabled",
        "--details-url",
        detailsUrl,
      ],
      {
        env: {
          ...process.env,
          GITHUB_ACTIONS: "true",
          GITHUB_REPOSITORY: "Soulike/ai-review-workflow",
          GITHUB_API_URL: api.url,
          AI_REVIEW_TOKEN: "installation-token",
        },
      },
    ),
    (error: unknown) => {
      assert.ok(error instanceof Error && "stderr" in error);
      assert.match(String(error.stderr), /Repository.*required/u);
      return true;
    },
  );
  assert.equal(api.requests.length, 0);
});

const failureCases = [
  {
    code: "engine",
    title: "engine failed",
    hint: "engine failure",
    uncertainty: "a verdict and publication cannot be confirmed",
  },
  {
    code: "dispatch",
    title: "dispatch failed",
    hint: "retry safely",
    uncertainty: "no workflow run started",
  },
  {
    code: "missing-search-secret",
    title: "search backend unavailable",
    hint: "DeepSeek Web or Tavily",
    uncertainty: "inference did not run",
  },
  {
    code: "github-api-error",
    title: "GitHub API failed",
    hint: "App permissions",
    uncertainty: "review completion and publication cannot be confirmed",
  },
  {
    code: "invalid-input",
    title: "invalid dispatch input",
    hint: "correct dispatch inputs",
    uncertainty: "inference did not run",
  },
  {
    code: "unexpected-code",
    title: "review failed",
    hint: "reported failure",
    uncertainty: "review completion and publication cannot be confirmed",
  },
];

test("maps blocking findings, explicit skips, and each failure code without leaking unverified causes", async (t) => {
  for (const scenario of [
    {
      args: ["--state", "ready", "--verdict", "needs-change"],
      conclusion: "failure",
      title: "changes required",
      hint: "Push fixes",
      uncertainty: "open blocking findings",
    },
    {
      args: ["--state", "disabled"],
      conclusion: "skipped",
      title: "disabled on base",
      hint: "Re-enable review on the default branch",
      uncertainty: "no inference or PR comment",
    },
    {
      args: ["--state", "stale", "--stale-reason", "head-mismatch"],
      conclusion: "skipped",
      title: "stale head",
      hint: "latest commit",
      uncertainty: "no review was published",
    },
    {
      args: ["--state", "stale", "--stale-reason", "closed"],
      conclusion: "skipped",
      title: "pull request closed",
      hint: "reopen it",
      uncertainty: "no review was published",
    },
    {
      args: ["--state", "stale", "--stale-reason", "draft"],
      conclusion: "cancelled",
      title: "draft pull request",
      hint: "Mark the pull request ready",
      uncertainty: "no inference runs",
    },
    {
      args: ["--state", "cancelled"],
      conclusion: "cancelled",
      title: "cancelled",
      hint: "click Re-run or comment /review",
      uncertainty: "no completed verdict",
    },
    ...failureCases.map(({ code, title, hint, uncertainty }) => ({
      args: [
        "--state",
        "error",
        "--error-code",
        code,
        "--error",
        "secret=private-value; unverified cause",
      ],
      conclusion: "failure",
      title,
      hint,
      uncertainty,
    })),
  ]) {
    const api = await fakeGitHub(t);
    await run(api.url, [...baseArgs, ...scenario.args]);
    assert.equal(api.requests.length, 1);
    const request = api.requests[0];
    assert.ok(request);
    assert.ok(request.body !== null && typeof request.body === "object");
    assert.ok(
      "conclusion" in request.body &&
        "details_url" in request.body &&
        "output" in request.body,
    );
    assert.equal(request.body.conclusion, scenario.conclusion);
    assert.equal(request.body.details_url, detailsUrl);
    assert.ok(
      request.body.output !== null && typeof request.body.output === "object",
    );
    assert.ok(
      "title" in request.body.output && "summary" in request.body.output,
    );
    assert.equal(request.body.output.title, `AI Review: ${scenario.title}`);
    assert.ok(typeof request.body.output.summary === "string");
    assert.ok(
      request.body.output.summary.startsWith(
        `[Open central Actions run](${detailsUrl})\n\n`,
      ),
    );
    assert.ok(request.body.output.summary.includes(scenario.hint));
    assert.ok(request.body.output.summary.includes(scenario.uncertainty));
    assert.doesNotMatch(
      request.body.output.summary,
      /private-value|unverified cause/u,
    );
  }
});

test("preserves #64 configuration diagnostics and emits unavailable context explicitly", async (t) => {
  const api = await fakeGitHub(t);
  await run(api.url, [
    "--repo",
    "octo/repo",
    "--check-run-id",
    "456",
    "--details-url",
    detailsUrl,
    "--state",
    "error",
    "--error-field",
    "reasoning_effort",
    "--error",
    "reasoning_effort must be one of none, minimal, low, medium, high, xhigh, max.",
  ]);
  const request = api.requests[0];
  assert.ok(request);
  assert.ok(
    request.body !== null &&
      typeof request.body === "object" &&
      "output" in request.body,
  );
  assert.ok(
    request.body.output !== null &&
      typeof request.body.output === "object" &&
      "summary" in request.body.output,
  );
  assert.match(
    String(request.body.output.summary),
    /Mode: not available\nModel: not available/u,
  );
  assert.match(
    String(request.body.output.summary),
    /Invalid field: reasoning_effort; reasoning_effort must be one of/u,
  );
  assert.match(String(request.body.output.summary), /default branch \(base\)/u);
});

test("rejects malformed required inputs before any GitHub write", async (t) => {
  const api = await fakeGitHub(t);
  for (const [args, pattern] of [
    [
      [
        "--repo",
        "bad",
        "--check-run-id",
        "456",
        "--details-url",
        detailsUrl,
        "--state",
        "disabled",
      ],
      /Repository must/u,
    ],
    [
      [
        "--repo",
        "octo/repo",
        "--check-run-id",
        "1e3",
        "--details-url",
        detailsUrl,
        "--state",
        "disabled",
      ],
      /Check Run ID must/u,
    ],
    [
      [
        "--repo",
        "octo/repo",
        "--check-run-id",
        "456",
        "--details-url",
        "http://github.com/Soulike/ai-review-workflow/actions/runs/123",
        "--state",
        "disabled",
      ],
      /Details URL must/u,
    ],
    [
      [
        "--repo",
        "octo/repo",
        "--check-run-id",
        "456",
        "--details-url",
        detailsUrl,
        "--state",
        "ready",
      ],
      /requires --verdict/u,
    ],
    [
      [
        "--repo",
        "octo/repo",
        "--check-run-id",
        "456",
        "--details-url",
        detailsUrl,
        "--state",
        "error",
      ],
      /requires --error/u,
    ],
    [
      [
        "--repo",
        "octo/repo",
        "--check-run-id",
        "456",
        "--details-url",
        detailsUrl,
        "--state",
        "disabled",
        "--mode",
        "invalid",
      ],
      /Mode must/u,
    ],
  ] satisfies Array<[string[], RegExp]>) {
    await assert.rejects(run(api.url, args), (error: unknown) => {
      assert.ok(error instanceof Error && "code" in error && error.code === 1);
      assert.ok("stderr" in error);
      assert.match(String(error.stderr), pattern);
      return true;
    });
  }
  await assert.rejects(
    run(api.url, [...baseArgs, "--state", "disabled"], ""),
    (error: unknown) => {
      assert.ok(error instanceof Error && "stderr" in error);
      assert.match(String(error.stderr), /Installation token.*required/u);
      return true;
    },
  );
  assert.equal(api.requests.length, 0);
});

test("reports GitHub API failures without exposing the server body or credentials", async (t) => {
  const api = await fakeGitHub(t, 403);
  await assert.rejects(
    run(api.url, [...baseArgs, "--state", "disabled"]),
    (error: unknown) => {
      assert.ok(error instanceof Error && "code" in error && error.code === 1);
      assert.ok("stderr" in error);
      assert.match(String(error.stderr), /HTTP 403.*checks: write/u);
      assert.doesNotMatch(
        String(error.stderr),
        /Not Found|installation-token/u,
      );
      return true;
    },
  );
  assert.equal(api.requests.length, 1);
});

test("wires environment inputs and --help without requiring credentials", async (t) => {
  const api = await fakeGitHub(t);
  const result = await execute(process.execPath, [entrypoint], {
    env: {
      ...process.env,
      GITHUB_API_URL: api.url,
      AI_REVIEW_TOKEN: "installation-token",
      AI_REVIEW_REPOSITORY: "octo/repo",
      AI_REVIEW_CHECK_RUN_ID: "456",
      AI_REVIEW_STATE: "ready",
      AI_REVIEW_VERDICT: "approved",
      AI_REVIEW_FORCE_FULL: "true",
      AI_REVIEW_MODEL: "gpt-6.1-sol",
      AI_REVIEW_DETAILS_URL: detailsUrl,
    },
  });
  assert.match(result.stdout, /success/u);
  assert.equal(api.requests.length, 1);
  const request = api.requests[0];
  assert.ok(
    request &&
      request.body !== null &&
      typeof request.body === "object" &&
      "output" in request.body,
  );
  assert.ok(
    request.body.output !== null &&
      typeof request.body.output === "object" &&
      "summary" in request.body.output,
  );
  assert.match(String(request.body.output.summary), /Mode: full/u);
  const help = await execute(process.execPath, [entrypoint, "--help"], {
    env: {},
  });
  assert.match(help.stdout, /--check-run-id/u);
  assert.match(help.stdout, /AI_REVIEW_STATE/u);
  assert.match(help.stdout, /invalid-config/u);
});
