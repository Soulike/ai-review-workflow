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

const body = JSON.stringify({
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
});
const headers = {
  "content-type": "application/json",
  "x-github-event": "pull_request",
  "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
};

test(
  "workerd boots wrangler.jsonc with fetch_redirect_error and explicit User-Agent",
  { timeout: 30_000 },
  async (t) => {
    const userAgents: Array<string | undefined> = [];
    let redirectNext = false;
    let redirectFollowed = false;
    const server = http.createServer((request, response) => {
      request.resume();
      userAgents.push(request.headers["user-agent"]);
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/redirect-target") {
        redirectFollowed = true;
        response.writeHead(200).end("{}");
      } else if (redirectNext) {
        redirectNext = false;
        response.writeHead(302, {
          location: `http://${request.headers.host}/redirect-target`,
        });
        response.end();
      } else if (url.pathname === "/app/installations/10/access_tokens") {
        response.writeHead(201, { "content-type": "application/json" });
        response.end(JSON.stringify({ token: "consumer-token" }));
      } else {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ permission: "read" }));
      }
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

    const denied = await harness.fetch("https://worker.example/webhook", {
      method: "POST",
      headers,
      body,
    });
    assert.equal(denied.status, 403);
    assert.equal(userAgents.length, 2);
    for (const ua of userAgents) {
      assert.match(ua ?? "", /Soulike-ai-review-workflow/u);
    }

    redirectNext = true;
    const redirected = await harness.fetch("https://worker.example/webhook", {
      method: "POST",
      headers,
      body,
    });
    assert.equal(redirected.status, 502);
    assert.equal(redirectFollowed, false);
  },
);
