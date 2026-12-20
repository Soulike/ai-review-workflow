import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync } from "node:crypto";
import http from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createTestHarness } from "wrangler";

const workerRoot = fileURLToPath(new URL("../", import.meta.url));
const secret = "workerd-test-webhook-secret";
const pkcs1Key = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
}).privateKey;

function signedWebhook(payload: Record<string, unknown>): {
  headers: Record<string, string>;
  body: string;
} {
  const body = JSON.stringify(payload);
  const sig = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  return {
    headers: {
      "content-type": "application/json",
      "x-github-event": "pull_request",
      "x-hub-signature-256": sig,
    },
    body,
  };
}

const openedPayload = {
  action: "opened",
  repository: {
    id: 456,
    name: "consumer",
    full_name: "acme/consumer",
    owner: { login: "acme" },
    private: false,
  },
  installation: { id: 10 },
  sender: { login: "alice", type: "User" },
  pull_request: {
    number: 42,
    state: "open",
    draft: false,
    merged: false,
    merged_at: null,
    head: { sha: "a".repeat(40) },
    base: { sha: "c".repeat(40) },
  },
};

test(
  "workerd runtime enforces wrangler.jsonc fetch_redirect_error, sends explicit User-Agent, and rejects redirects",
  { timeout: 30_000 },
  async (t) => {
    const requests: Array<{
      path: string;
      userAgent: string | undefined;
      authorization: string | undefined;
    }> = [];
    let redirectNextTokenRequest = false;
    let redirectTargetHit = false;

    const server = http.createServer((request, response) => {
      void (async () => {
        for await (const chunk of request) {
          void chunk;
        }
        const host = request.headers.host ?? "127.0.0.1";
        const url = new URL(request.url ?? "/", `http://${host}`);
        requests.push({
          path: url.pathname,
          userAgent: request.headers["user-agent"],
          authorization: request.headers.authorization,
        });
        const send = (status: number, data: unknown = {}) => {
          response.writeHead(status, { "content-type": "application/json" });
          response.end(status === 204 ? undefined : JSON.stringify(data));
        };
        if (url.pathname === "/redirect-target") {
          redirectTargetHit = true;
          return send(200, { token: "leaked" });
        }
        if (
          url.pathname === "/app/installations/10/access_tokens" &&
          redirectNextTokenRequest
        ) {
          redirectNextTokenRequest = false;
          response.writeHead(302, {
            location: `http://${host}/redirect-target`,
          });
          response.end();
          return;
        }
        if (url.pathname === "/app/installations/10/access_tokens") {
          return send(201, { token: "consumer-token" });
        }
        if (
          url.pathname === "/repos/acme/consumer/collaborators/alice/permission"
        ) {
          return send(200, { permission: "write" });
        }
        if (
          url.pathname ===
          `/repos/acme/consumer/commits/${"a".repeat(40)}/check-runs`
        ) {
          return send(200, { total_count: 0, check_runs: [] });
        }
        if (
          url.pathname === "/repos/acme/consumer/check-runs" &&
          request.method === "POST"
        ) {
          return send(201, { id: 100 });
        }
        if (url.pathname === "/repos/Soulike/ai-review-workflow/installation") {
          return send(200, { id: 20 });
        }
        if (url.pathname === "/app/installations/20/access_tokens") {
          return send(201, { token: "central-token" });
        }
        if (
          url.pathname ===
          "/repos/Soulike/ai-review-workflow/actions/workflows/app-review.yml/dispatches"
        ) {
          return send(204);
        }
        return send(404);
      })().catch((error: unknown) => {
        response.writeHead(500).end(String(error));
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    t.after(
      () =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        }),
    );
    const address = server.address();
    assert(address !== null && typeof address === "object");

    const harness = createTestHarness({
      root: workerRoot,
      workers: [
        {
          configPath: "./wrangler.jsonc",
          vars: {
            GITHUB_APP_ID: "123",
            AI_REVIEW_APP_SLUG: "ai-review",
            GITHUB_API_BASE_URL: `http://127.0.0.1:${address.port}`,
          },
          secrets: {
            GITHUB_APP_PRIVATE_KEY: pkcs1Key,
            GITHUB_WEBHOOK_SECRET: secret,
          },
        },
      ],
    });
    t.after(() => harness.close());
    await harness.listen();

    const webhookPayload = signedWebhook(openedPayload);
    const ok = await harness.fetch("https://worker.example/webhook", {
      method: "POST",
      headers: webhookPayload.headers,
      body: webhookPayload.body,
    });
    assert.equal(ok.status, 200, await ok.text());
    assert.ok(requests.length >= 6);
    for (const req of requests) {
      assert.match(req.userAgent ?? "", /Soulike-ai-review-workflow/u);
    }

    redirectNextTokenRequest = true;
    const redirected = await harness.fetch("https://worker.example/webhook", {
      method: "POST",
      headers: webhookPayload.headers,
      body: webhookPayload.body,
    });
    assert.equal(redirected.status, 502);
    assert.equal(redirectTargetHit, false);
  },
);
