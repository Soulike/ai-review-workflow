import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { CheckRunProgress } from "./check-run-progress.ts";

type Request = {
  method: string;
  url: URL;
  authorization: string | undefined;
  body: unknown;
};

async function fakeGitHub(
  t: test.TestContext,
  respond: (request: Request) => {
    status?: number;
    body: unknown;
    headers?: Record<string, string>;
    delayMs?: number;
  },
) {
  const requests: Request[] = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const call: Request = {
        method: request.method ?? "",
        url: new URL(request.url ?? "/", `http://${request.headers.host}`),
        authorization: request.headers.authorization,
        body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "null"),
      };
      requests.push(call);
      const result = respond(call);
      const send = () => {
        response.writeHead(result.status ?? 200, {
          "content-type": "application/json",
          ...result.headers,
        });
        response.end(JSON.stringify(result.body));
      };
      if (result.delayMs === undefined) {
        send();
      } else {
        const timer = setTimeout(send, result.delayMs);
        response.once("close", () => clearTimeout(timer));
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(
    () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  );
  const address = server.address();
  assert(address && typeof address === "object");
  return { url: `http://127.0.0.1:${address.port}`, requests };
}

async function workflow(t: test.TestContext, content?: string) {
  const directory = await mkdtemp(path.join(tmpdir(), "review-progress-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "workflow.yml");
  await writeFile(
    file,
    content ??
      "jobs:\n  observe:\n    name: Live observer\n  publish:\n    name: Final publisher\n",
  );
  return file;
}

const consumer = {
  repository: "acme/consumer",
  checkRunId: "456",
  token: "consumer-token",
  model: "review-model",
  reasoningEffort: "high",
  searchBackend: "search-backend",
};
const runUrl =
  "https://github.com/Soulike/ai-review-workflow/actions/runs/123/attempts/2";
const jobsPath =
  "/repos/Soulike/ai-review-workflow/actions/runs/123/attempts/2/jobs";
const checkPath = "/repos/acme/consumer/check-runs/456";
const now = Date.parse("2026-01-01T00:02:30Z");
const runningJob = {
  id: 2,
  name: "Engine / analysis",
  html_url:
    "https://github.com/Soulike/ai-review-workflow/actions/runs/123/job/2",
  status: "in_progress",
  conclusion: null,
  started_at: "2026-01-01T00:01:00Z",
  completed_at: null,
  steps: [{ name: "Analyze changes", status: "in_progress" }],
};

async function monitor(
  t: test.TestContext,
  api: string,
  options: {
    manifest?: string;
    intervalMs?: number;
    settleTimeoutMs?: number;
    requestTimeoutMs?: number;
    warn?: (message: string) => void;
  } = {},
) {
  const { manifest, ...overrides } = options;
  return new CheckRunProgress({
    repository: "Soulike/ai-review-workflow",
    runId: "123",
    runAttempt: "2",
    token: "central-token",
    syncJob: "observe",
    reportJob: "publish",
    workflowPath: await workflow(t, manifest),
    apiBaseUrl: api,
    intervalMs: 1,
    now: () => now,
    ...overrides,
  });
}

test("forwards raw jobs and active steps on successive ticks without mutating the gate", async (t) => {
  let ticks = 0;
  let currentTime = now;
  const api = await fakeGitHub(t, (request) => {
    if (request.url.pathname === jobsPath) {
      assert.match(request.authorization ?? "", /central-token$/u);
      assert.equal(request.url.searchParams.get("per_page"), "100");
      ticks++;
      return {
        body: {
          total_count: 4,
          jobs:
            ticks > 2
              ? [{ name: "Final publisher", status: "queued" }]
              : [
                  {
                    name: "Prepare",
                    status: "completed",
                    conclusion: "success",
                    started_at: "2026-01-01T00:00:00Z",
                    completed_at: "2026-01-01T00:00:20Z",
                  },
                  runningJob,
                  { name: "Unselected engine", conclusion: "skipped" },
                  { name: "Live observer", status: "in_progress" },
                ],
        },
      };
    }
    assert.equal(request.url.pathname, checkPath);
    assert.match(request.authorization ?? "", /consumer-token$/u);
    if (request.method === "GET") return { body: { status: "in_progress" } };
    assert.equal(request.method, "PATCH");
    currentTime += 15_000;
    return { body: { id: 456 } };
  });
  const progress = new CheckRunProgress({
    repository: "Soulike/ai-review-workflow",
    runId: "123",
    runAttempt: "2",
    token: "central-token",
    syncJob: "observe",
    reportJob: "publish",
    workflowPath: await workflow(t),
    apiBaseUrl: api.url,
    intervalMs: 1,
    now: () => currentTime,
  });

  await progress.sync(consumer);

  const patches = api.requests.filter((request) => request.method === "PATCH");
  assert.equal(patches.length, 2);
  for (const patch of patches) {
    assert.ok(
      typeof patch.body === "object" &&
        patch.body !== null &&
        "output" in patch.body,
    );
    assert.deepEqual(Object.keys(patch.body).sort(), ["details_url", "output"]);
    assert.ok(
      typeof patch.body.output === "object" &&
        patch.body.output !== null &&
        "summary" in patch.body.output,
    );
    assert.equal(
      "title" in patch.body.output && patch.body.output.title,
      "AI Review: running",
    );
    const summary = String(patch.body.output.summary);
    assert.ok(summary.startsWith(`[Open central Actions run](${runUrl})`));
    assert.match(summary, /Model: review-model/u);
    assert.match(summary, /Reasoning effort: high/u);
    assert.match(summary, /Search backend: search-backend/u);
    assert.ok(summary.includes("| Prepare | success | 20s |"));
    assert.ok(
      summary.includes(
        "| [Engine / analysis](https://github.com/Soulike/ai-review-workflow/actions/runs/123/job/2) | in_progress |",
      ),
    );
    assert.ok(summary.includes("Analyze changes"));
    assert.doesNotMatch(
      summary,
      /Unselected engine|Live observer|Final publisher/u,
    );
  }
  assert.match(JSON.stringify(patches[0]?.body), /2026-01-01T00:02:30\.000Z/u);
  assert.match(JSON.stringify(patches[0]?.body), /1m 30s/u);
  assert.match(JSON.stringify(patches[1]?.body), /2026-01-01T00:02:45\.000Z/u);
  assert.equal(ticks, 3);
});

test("waits for the synchronizer to complete and returns the final raw timing table with failed steps", async (t) => {
  let polls = 0;
  const api = await fakeGitHub(t, (request) => {
    assert.equal(request.method, "GET");
    assert.equal(request.url.pathname, jobsPath);
    polls++;
    return {
      body: {
        total_count: 5,
        jobs: [
          {
            ...runningJob,
            status: "completed",
            conclusion: "failure",
            completed_at: "2026-01-01T00:02:00Z",
            steps: [
              { name: "Check out", status: "completed", conclusion: "success" },
              {
                name: "Verify comment-memory origin",
                status: "completed",
                conclusion: "failure",
              },
            ],
          },
          {
            name: "Engine / post-check",
            status: "completed",
            conclusion: "failure",
            started_at: "2026-01-01T00:02:00Z",
            completed_at: "2026-01-01T00:02:10Z",
            steps: [],
          },
          {
            name: "Prepare",
            status: "completed",
            conclusion: "success",
            started_at: "2026-01-01T00:00:00Z",
            completed_at: "2026-01-01T00:00:20Z",
          },
          {
            name: "Live observer",
            status: polls === 1 ? "in_progress" : "completed",
            conclusion: polls === 1 ? null : "failure",
          },
          { name: "Final publisher", status: "in_progress" },
        ],
      },
    };
  });
  const progress = await monitor(t, api.url);

  const final = await progress.finish();

  assert.ok(final !== undefined);
  assert.equal(polls, 2);
  assert.equal(
    final.table,
    "| Job | Status / conclusion | Elapsed | Step |\n" +
      "| --- | --- | --- | --- |\n" +
      "| [Engine / analysis](https://github.com/Soulike/ai-review-workflow/actions/runs/123/job/2) | failure | 1m 0s | Verify comment-memory origin |\n" +
      "| Engine / post-check | failure | 10s |  |\n" +
      "| Prepare | success | 20s |  |",
  );
  assert.deepEqual(final.failedJobs, [
    {
      job: "Engine / analysis",
      steps: ["Verify comment-memory origin"],
    },
    {
      job: "Engine / post-check",
      steps: [],
    },
  ]);
});

test("escapes raw job and active or failed step names without letting them break the table", async (t) => {
  const api = await fakeGitHub(t, (request) => {
    assert.equal(request.url.pathname, jobsPath);
    return {
      body: {
        total_count: 2,
        jobs: [
          {
            ...runningJob,
            name: "[scan]|`*_<tag>\nnext",
            steps: [{ name: "Run | [tool] & <script>", status: "in_progress" }],
          },
          {
            ...runningJob,
            name: "Engine / fail",
            status: "completed",
            conclusion: "failure",
            completed_at: "2026-01-01T00:02:00Z",
            steps: [
              {
                name: "Fail | [step] & <tag>",
                status: "completed",
                conclusion: "failure",
              },
            ],
          },
        ],
      },
    };
  });
  const progress = await monitor(t, api.url);

  const final = await progress.finish();

  assert.ok(final !== undefined);
  assert.ok(final.table.includes("[\\[scan\\]\\|\\`\\*\\_&lt;tag&gt; next]("));
  assert.ok(final.table.includes("Run \\| \\[tool\\] &amp; &lt;script&gt;"));
  assert.ok(final.table.includes("Fail \\| \\[step\\] &amp; &lt;tag&gt;"));
  assert.equal(final.table.split("\n").length, 4);
});

test("keeps live summaries and final tables below the Checks limit with visible whole-row truncation", async (t) => {
  let polls = 0;
  const jobs = Array.from({ length: 100 }, (_, index) => ({
    ...runningJob,
    name: `Job ${index}: ${"x".repeat(1_000)}`,
  }));
  const api = await fakeGitHub(t, (request) => {
    if (request.url.pathname === jobsPath) {
      polls++;
      return {
        body: {
          total_count: polls > 2 ? 1 : jobs.length,
          jobs:
            polls > 2 ? [{ name: "Final publisher", status: "queued" }] : jobs,
        },
      };
    }
    assert.equal(request.url.pathname, checkPath);
    return {
      body: request.method === "GET" ? { status: "in_progress" } : { id: 456 },
    };
  });
  const progress = await monitor(t, api.url);

  const final = await progress.finish();
  await progress.sync(consumer);

  assert.ok(final !== undefined);
  const patch = api.requests.find((request) => request.method === "PATCH");
  assert.ok(patch && typeof patch.body === "object" && patch.body !== null);
  assert.ok("output" in patch.body);
  assert.ok(
    typeof patch.body.output === "object" &&
      patch.body.output !== null &&
      "summary" in patch.body.output,
  );
  for (const output of [final.table, String(patch.body.output.summary)]) {
    assert.ok(output.length < 65_535);
    assert.ok(output.includes("Progress table truncated"));
    assert.ok(output.includes("Job 0:"));
    assert.ok(!output.includes("Job 99:"));
    assert.match(output, /\| 1m 30s \| Analyze changes \|\n\n/u);
  }
});

test("does not patch a consumer Check Run that is already completed", async (t) => {
  const api = await fakeGitHub(t, (request) => {
    assert.equal(request.method, "GET");
    if (request.url.pathname === jobsPath) {
      return { body: { total_count: 1, jobs: [runningJob] } };
    }
    assert.equal(request.url.pathname, checkPath);
    return { body: { status: "completed", conclusion: "cancelled" } };
  });
  const progress = await monitor(t, api.url);

  await progress.sync(consumer);

  assert.equal(api.requests.length, 2);
  assert.equal(
    api.requests.filter((request) => request.method === "PATCH").length,
    0,
  );
});

test("uses YAML keys when names are omitted and stops before reading the consumer once the reporter appears", async (t) => {
  const api = await fakeGitHub(t, (request) => {
    assert.equal(request.url.pathname, jobsPath);
    return {
      body: { total_count: 1, jobs: [{ name: "publish", status: "queued" }] },
    };
  });
  const progress = await monitor(t, api.url, {
    manifest: "jobs:\n  observe: {}\n  publish: {}\n",
  });

  await progress.sync(consumer);

  assert.equal(api.requests.length, 1);
});

test("fails explicitly before API access when a referenced workflow job key has drifted", async (t) => {
  const api = await fakeGitHub(t, () => {
    assert.fail("A workflow with a missing peer job must not access GitHub.");
  });
  const progress = await monitor(t, api.url, {
    manifest: "jobs:\n  observe: {}\n  renamed_publisher: {}\n",
  });

  await assert.rejects(
    progress.sync(consumer),
    /referenced progress job is missing/u,
  );

  assert.equal(api.requests.length, 0);
});

test("detects the reporter on later jobs pages before issuing any progress update", async (t) => {
  const api = await fakeGitHub(t, (request) => {
    assert.equal(request.url.pathname, jobsPath);
    if (request.url.searchParams.get("page") === "2") {
      return {
        body: {
          total_count: 101,
          jobs: [{ name: "Final publisher", status: "queued" }],
        },
      };
    }
    const next = new URL(request.url);
    next.searchParams.set("page", "2");
    return {
      headers: { link: `<${next.href}>; rel="next"` },
      body: {
        total_count: 101,
        jobs: Array.from({ length: 100 }, (_, id) => ({ ...runningJob, id })),
      },
    };
  });
  const progress = await monitor(t, api.url);

  await progress.sync(consumer);

  assert.equal(api.requests.length, 2);
});

test("keeps polling across lazy reusable-job gaps even when all visible jobs have completed", async (t) => {
  let polls = 0;
  const api = await fakeGitHub(t, (request) => {
    if (request.url.pathname === jobsPath) {
      polls++;
      const jobs =
        polls === 1
          ? [{ ...runningJob, status: "completed", conclusion: "success" }]
          : polls === 2
            ? [{ ...runningJob, name: "Later-created job" }]
            : [{ name: "Final publisher", status: "queued" }];
      return { body: { total_count: jobs.length, jobs } };
    }
    assert.equal(request.url.pathname, checkPath);
    return {
      body: request.method === "GET" ? { status: "in_progress" } : { id: 456 },
    };
  });
  const progress = await monitor(t, api.url);

  await progress.sync(consumer);

  const patches = api.requests.filter((request) => request.method === "PATCH");
  assert.equal(patches.length, 2);
  assert.ok(JSON.stringify(patches[1]?.body).includes("Later-created job"));
});

test("warns and stops on permanent authentication or access failure without affecting the gate", async (t) => {
  const warnings: string[] = [];
  const api = await fakeGitHub(t, () => ({
    status: 403,
    body: { message: "private diagnostic with central-token" },
  }));
  const progress = await monitor(t, api.url, {
    warn: (message) => warnings.push(message),
  });

  await progress.sync(consumer);

  assert.equal(api.requests.length, 1);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? "", /403/u);
  assert.doesNotMatch(warnings.join("\n"), /central-token|private diagnostic/u);
});

test("warns and omits the optional final table when the jobs API is unavailable", async (t) => {
  const warnings: string[] = [];
  const api = await fakeGitHub(t, () => ({
    status: 503,
    body: { message: "private diagnostic with central-token" },
  }));
  const progress = await monitor(t, api.url, {
    warn: (message) => warnings.push(message),
  });

  const text = await progress.finish();

  assert.equal(text, undefined);
  assert.equal(api.requests.length, 1);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? "", /503/u);
  assert.doesNotMatch(warnings.join("\n"), /central-token|private diagnostic/u);
});

test("retries a transient lookup failure on the next tick and resumes progress", async (t) => {
  let polls = 0;
  const warnings: string[] = [];
  const api = await fakeGitHub(t, (request) => {
    if (request.url.pathname === jobsPath) {
      polls++;
      if (polls === 1) return { status: 503, body: { message: "Unavailable" } };
      const jobs =
        polls === 2
          ? [runningJob]
          : [{ name: "Final publisher", status: "queued" }];
      return { body: { total_count: jobs.length, jobs } };
    }
    assert.equal(request.url.pathname, checkPath);
    return {
      body: request.method === "GET" ? { status: "in_progress" } : { id: 456 },
    };
  });
  const progress = await monitor(t, api.url, {
    warn: (message) => warnings.push(message),
  });

  await progress.sync(consumer);

  assert.equal(polls, 3);
  assert.equal(
    api.requests.filter((request) => request.method === "PATCH").length,
    1,
  );
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? "", /503.*retrying/u);
});

test("stops after consecutive transient failures rather than polling indefinitely", async (t) => {
  const warnings: string[] = [];
  const api = await fakeGitHub(t, () => ({
    status: 503,
    body: { message: "Unavailable" },
  }));
  const progress = await monitor(t, api.url, {
    warn: (message) => warnings.push(message),
  });

  await progress.sync(consumer);

  assert.equal(api.requests.length, 3);
  assert.equal(warnings.length, 3);
  assert.match(warnings.at(-1) ?? "", /stopping optional updates/u);
});

test("bounds silent HTTP requests and settles them before stopping optional updates", async (t) => {
  const warnings: string[] = [];
  const api = await fakeGitHub(t, () => ({
    status: 403,
    body: { message: "Diagnostic fallback: the request did not time out." },
    delayMs: 2_000,
  }));
  const progress = await monitor(t, api.url, {
    requestTimeoutMs: 300,
    warn: (message) => warnings.push(message),
  });

  await progress.sync(consumer);

  assert.equal(api.requests.length, 3);
  assert.equal(warnings.length, 3);
  assert.ok(warnings.every((warning) => warning.includes("network, timeout")));
  assert.match(warnings.at(-1) ?? "", /stopping optional updates/u);
});

test("warns and returns the available timing table when the synchronizer does not settle", async (t) => {
  const warnings: string[] = [];
  const api = await fakeGitHub(t, () => ({
    body: {
      total_count: 2,
      jobs: [runningJob, { name: "Live observer", status: "in_progress" }],
    },
  }));
  const progress = await monitor(t, api.url, {
    intervalMs: 20,
    settleTimeoutMs: 200,
    warn: (message) => warnings.push(message),
  });

  const final = await progress.finish();

  assert.ok(final?.table.includes("Engine / analysis"));
  assert.ok(api.requests.length > 1);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? "", /reporting deadline.*terminal outcome/u);
});

test("clips a pending final HTTP lookup to the remaining handoff budget", async (t) => {
  const warnings: string[] = [];
  const api = await fakeGitHub(t, () => ({
    status: 403,
    body: { message: "Diagnostic fallback: the handoff budget was exceeded." },
    delayMs: 2_000,
  }));
  const progress = await monitor(t, api.url, {
    requestTimeoutMs: 5_000,
    settleTimeoutMs: 300,
    warn: (message) => warnings.push(message),
  });

  const text = await progress.finish();

  assert.equal(text, undefined);
  assert.equal(api.requests.length, 1);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? "", /network, timeout/u);
  assert.doesNotMatch(warnings[0] ?? "", /HTTP 403/u);
});
