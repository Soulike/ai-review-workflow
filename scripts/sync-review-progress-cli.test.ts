import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import http from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parseDocument } from "yaml";

test(
  "forwards scoped credentials and review context until the outer reporter appears",
  { timeout: 45_000 },
  async (t) => {
    const manifest = parseDocument(
      await readFile(
        new URL("../.github/workflows/app-review.yml", import.meta.url),
        "utf8",
      ),
    );
    const reportName = manifest.getIn(["jobs", "report_check_run", "name"]);
    const syncName = manifest.getIn(["jobs", "sync_progress", "name"]);
    assert.ok(typeof reportName === "string" && typeof syncName === "string");
    const runUrl =
      "https://github.com/Soulike/ai-review-workflow/actions/runs/123/attempts/2";
    const jobsPath =
      "/repos/Soulike/ai-review-workflow/actions/runs/123/attempts/2/jobs";
    const checkPath = "/repos/acme/consumer/check-runs/456";
    const requests: Array<{
      method: string;
      authorization: string | undefined;
      body: unknown;
    }> = [];
    let lookups = 0;
    const server = http.createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const method = request.method ?? "";
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        requests.push({
          method,
          authorization: request.headers.authorization,
          body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "null"),
        });
        let body: unknown;
        let status = 200;
        if (method === "GET" && url.pathname === jobsPath) {
          lookups++;
          body = {
            total_count: 2,
            jobs: [
              {
                name: "Engine / analysis",
                html_url: `${runUrl}/job/789`,
                status: "in_progress",
                conclusion: null,
                started_at: new Date().toISOString(),
                completed_at: null,
                steps: [{ name: "Analyze changes", status: "in_progress" }],
              },
              lookups === 1
                ? { name: syncName, status: "in_progress" }
                : { name: reportName, status: "queued" },
            ],
          };
        } else if (method === "GET" && url.pathname === checkPath) {
          body = { status: "in_progress" };
        } else if (method === "PATCH" && url.pathname === checkPath) {
          body = { id: 456 };
        } else {
          status = 404;
          body = {};
        }
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(body));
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
    assert.ok(address && typeof address === "object");

    const result = await promisify(execFile)(
      process.execPath,
      [fileURLToPath(new URL("./sync-review-progress.ts", import.meta.url))],
      {
        timeout: 30_000,
        env: {
          GITHUB_API_URL: `http://127.0.0.1:${address.port}`,
          GITHUB_REPOSITORY: "Soulike/ai-review-workflow",
          GITHUB_RUN_ID: "123",
          GITHUB_RUN_ATTEMPT: "2",
          GH_TOKEN: "central-token",
          AI_REVIEW_PROGRESS_JOB: "sync_progress",
          AI_REVIEW_REPORT_JOB: "report_check_run",
          AI_REVIEW_REPOSITORY: "acme/consumer",
          AI_REVIEW_CHECK_RUN_ID: "456",
          AI_REVIEW_TOKEN: "consumer-token",
          AI_REVIEW_MODEL: "review-model",
          AI_REVIEW_REASONING_EFFORT: "high",
          AI_REVIEW_SEARCH_BACKEND: "search-backend",
        },
      },
    );

    assert.equal(result.stderr, "");
    assert.deepEqual(
      requests.map(({ method }) => method),
      ["GET", "GET", "PATCH", "GET"],
    );
    assert.equal(requests[0]?.authorization, "token central-token");
    assert.equal(requests[1]?.authorization, "token consumer-token");
    const request = requests[2];
    assert.ok(request);
    const body = request.body;
    assert.ok(body !== null && typeof body === "object" && "output" in body);
    assert.ok(!("status" in body) && !("conclusion" in body));
    const output = body.output;
    assert.ok(
      output !== null &&
        typeof output === "object" &&
        "summary" in output &&
        typeof output.summary === "string",
    );
    assert.ok(output.summary.includes(`[Open central Actions run](${runUrl})`));
    assert.match(
      output.summary,
      /Model: review-model\nReasoning effort: high\nSearch backend: search-backend/u,
    );
    assert.match(output.summary, /Analyze changes/u);
    assert.ok(!output.summary.includes(syncName));
  },
);
