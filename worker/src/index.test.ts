import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync } from "node:crypto";
import http from "node:http";
import test from "node:test";
import { decodeJwt } from "jose";
import worker from "./index.ts";

const secret = "test-webhook-secret";
const keys = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
});
const repository = {
  id: 456,
  name: "consumer",
  full_name: "acme/consumer",
  owner: { login: "acme" },
  private: false,
};
const head = "a".repeat(40);
const previous = "b".repeat(40);
const base = "c".repeat(40);

function pr(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 42,
    state: "open",
    draft: false,
    merged: false,
    merged_at: null,
    head: { sha: head },
    base: { sha: base },
    ...overrides,
  };
}

function event(
  action: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    action,
    repository,
    installation: { id: 10 },
    sender: { login: "alice", type: "User" },
    ...extra,
  };
}

function signedRequest(
  body: string,
  signature?: string,
  name = "pull_request",
): Request {
  const headers = new Headers({
    "content-type": "application/json",
    "x-github-event": name,
  });
  if (signature !== undefined) headers.set("x-hub-signature-256", signature);
  return new Request("https://worker.example/webhook", {
    method: "POST",
    headers,
    body,
  });
}

function signature(body: string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

function webhook(name: string, payload: Record<string, unknown>): Request {
  const body = JSON.stringify(payload);
  return signedRequest(body, signature(body), name);
}

type Call = {
  method: string;
  path: string;
  authorization: string | undefined;
  userAgent: string | undefined;
  body: unknown;
};

async function fakeGitHub(
  t: test.TestContext,
  options: {
    permission?: string | null;
    pull?: Record<string, unknown>;
    runs?: Record<string, unknown>[];
    dispatchStatus?: number;
    tokenStatus?: number;
    centralInstallationId?: number;
    centralInstallationStatus?: number;
    centralTokenStatus?: number;
    centralTokenStatuses?: number[];
    cancelStatuses?: number[];
    checkStatus?: number;
    workflowRuns?: Record<string, unknown>[];
    pulls?: Record<number, Record<string, unknown>>;
    commitPulls?: Record<string, unknown>[];
  } = {},
) {
  const calls: Call[] = [];
  const checks = new Map<number, Record<string, unknown>>();
  for (const run of options.runs ?? []) {
    const id = run.id;
    if (typeof id === "number") checks.set(id, { ...run });
  }
  const workflowRuns = (options.workflowRuns ?? []).map((run) => ({ ...run }));
  const centralTokenStatuses = [...(options.centralTokenStatuses ?? [])];
  const cancelStatuses = [...(options.cancelStatuses ?? [])];
  const server = http.createServer((request, response) => {
    void (async () => {
      let raw = "";
      for await (const chunk of request) raw += String(chunk);
      const body: unknown = raw ? JSON.parse(raw) : undefined;
      const host = request.headers.host ?? "127.0.0.1";
      const url = new URL(request.url ?? "/", `http://${host}`);
      calls.push({
        method: request.method ?? "",
        path: url.pathname,
        authorization: request.headers.authorization,
        userAgent: request.headers["user-agent"],
        body,
      });
      function send(
        status: number,
        data: unknown = {},
        extraHeaders: Record<string, string> = {},
      ): void {
        response.writeHead(status, {
          "content-type": "application/json",
          ...extraHeaders,
        });
        response.end(status === 204 ? undefined : JSON.stringify(data));
      }
      const repositories =
        typeof body === "object" && body !== null && "repositories" in body
          ? body.repositories
          : undefined;
      const centralScope =
        Array.isArray(repositories) &&
        repositories.includes("ai-review-workflow");
      if (url.pathname === "/app/installations/10/access_tokens") {
        if (options.centralInstallationId === 10 && centralScope) {
          const status =
            centralTokenStatuses.shift() ?? options.centralTokenStatus ?? 201;
          send(status, { token: "central-token" });
        } else {
          send(options.tokenStatus ?? 201, { token: "consumer-token" });
        }
      } else if (
        url.pathname === "/repos/Soulike/ai-review-workflow/installation"
      ) {
        send(options.centralInstallationStatus ?? 200, {
          id: options.centralInstallationId ?? 20,
        });
      } else if (url.pathname === "/app/installations/20/access_tokens") {
        const status =
          centralTokenStatuses.shift() ?? options.centralTokenStatus ?? 201;
        send(status, { token: "central-token" });
      } else if (
        url.pathname === "/repos/acme/consumer/collaborators/alice/permission"
      ) {
        send(
          200,
          options.permission === null
            ? {}
            : { permission: options.permission ?? "write" },
        );
      } else if (/^\/repos\/acme\/consumer\/pulls\/\d+$/u.test(url.pathname)) {
        const number = Number(url.pathname.split("/").at(-1));
        const pull =
          options.pulls?.[number] ??
          (number === 42 ? (options.pull ?? pr()) : undefined);
        send(pull === undefined ? 404 : 200, pull);
      } else if (url.pathname.startsWith("/repos/acme/consumer/commits/")) {
        if (url.pathname.endsWith("/check-runs")) {
          assert.equal(url.searchParams.get("check_name"), "AI Review");
          assert.equal(url.searchParams.get("filter"), "all");
          const sha = url.pathname.split("/")[5];
          const matching = [...checks.values()].filter(
            (run) => run.sha === sha || run.sha === undefined,
          );
          const perPage = Number(url.searchParams.get("per_page") ?? "100");
          const page = Number(url.searchParams.get("page") ?? "1");
          const slice = matching.slice((page - 1) * perPage, page * perPage);
          const next = new URL(url.href);
          next.searchParams.set("page", String(page + 1));
          send(
            200,
            { total_count: matching.length, check_runs: slice },
            page * perPage < matching.length
              ? { link: `<${next.href}>; rel="next"` }
              : {},
          );
        } else if (url.pathname.endsWith("/pulls")) {
          send(200, options.commitPulls ?? [pr()]);
        } else send(404);
      } else if (
        url.pathname === "/repos/acme/consumer/check-runs" &&
        request.method === "POST"
      ) {
        if (options.checkStatus !== undefined) return send(options.checkStatus);
        assert(
          typeof body === "object" && body !== null && !Array.isArray(body),
        );
        const id = 100 + checks.size;
        checks.set(id, { ...body, id });
        send(201, { id });
      } else if (
        url.pathname.startsWith("/repos/acme/consumer/check-runs/") &&
        request.method === "PATCH"
      ) {
        const id = Number(url.pathname.split("/").at(-1));
        const old = checks.get(id);
        assert(old !== undefined);
        assert(
          typeof body === "object" && body !== null && !Array.isArray(body),
        );
        checks.set(id, { ...old, ...body });
        send(200, { id });
      } else if (
        url.pathname ===
        "/repos/Soulike/ai-review-workflow/actions/workflows/app-review.yml/dispatches"
      ) {
        send(options.dispatchStatus ?? 204);
      } else if (
        url.pathname ===
        "/repos/Soulike/ai-review-workflow/actions/workflows/app-review.yml/runs"
      ) {
        const matching = workflowRuns.filter(
          (run) => run.status === url.searchParams.get("status"),
        );
        const perPage = Number(url.searchParams.get("per_page") ?? "100");
        const page = Number(url.searchParams.get("page") ?? "1");
        const slice = matching.slice((page - 1) * perPage, page * perPage);
        const next = new URL(url.href);
        next.searchParams.set("page", String(page + 1));
        send(
          200,
          { total_count: matching.length, workflow_runs: slice },
          page * perPage < matching.length
            ? { link: `<${next.href}>; rel="next"` }
            : {},
        );
      } else if (
        url.pathname.startsWith(
          "/repos/Soulike/ai-review-workflow/actions/runs/",
        ) &&
        url.pathname.endsWith("/cancel")
      ) {
        const status = cancelStatuses.shift() ?? 202;
        if (status === 202) {
          const runId = Number(url.pathname.split("/")[6]);
          const matched = workflowRuns.find((run) => run.id === runId);
          if (matched) matched.status = "cancelled";
        }
        send(status);
      } else send(404);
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
  return {
    calls,
    checks,
    env: {
      GITHUB_APP_ID: "123",
      GITHUB_APP_PRIVATE_KEY: keys.privateKey,
      GITHUB_WEBHOOK_SECRET: secret,
      AI_REVIEW_APP_SLUG: "ai-review",
      GITHUB_API_BASE_URL: `http://127.0.0.1:${address.port}`,
    },
  };
}

test("rejects unsigned, malformed and tampered webhooks before contacting GitHub", async (t) => {
  const calls: string[] = [];
  const server = http.createServer((request, response) => {
    calls.push(request.url ?? "");
    response.writeHead(500).end();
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
  const env = {
    GITHUB_APP_ID: "123",
    GITHUB_APP_PRIVATE_KEY: "unused",
    GITHUB_WEBHOOK_SECRET: secret,
    AI_REVIEW_APP_SLUG: "ai-review",
    GITHUB_API_BASE_URL: `http://127.0.0.1:${address.port}`,
  };
  const body = '{"action":"opened","repository":{"private":false}}';
  const tampered = `sha256=${"0".repeat(64)}`;
  for (const request of [
    signedRequest(body),
    signedRequest(body, "sha256=not-hex"),
    signedRequest(body, tampered),
    signedRequest("{", signature("{")),
  ]) {
    const response = await worker.fetch(request, env);
    assert.equal(response.status, 400);
  }
  assert.deepEqual(calls, []);
});

test("dispatches an authorized public PR with an App JWT and separately scoped tokens", async (t) => {
  const { calls, checks, env } = await fakeGitHub(t);
  const response = await worker.fetch(
    webhook("pull_request", event("opened", { pull_request: pr() })),
    env,
  );
  assert.equal(response.status, 200);
  const jwtCall = calls.find(
    (call) => call.path === "/app/installations/10/access_tokens",
  );
  assert(jwtCall);
  const authorization = jwtCall.authorization;
  assert(typeof authorization === "string");
  assert(/^bearer /iu.test(authorization));
  const jwt = authorization.slice("bearer ".length);
  for (const call of calls) {
    assert.match(call.userAgent ?? "", /Soulike-ai-review-workflow/u);
  }
  const claims = decodeJwt(jwt);
  assert.equal(claims.iss, "123");
  assert(typeof claims.iat === "number" && typeof claims.exp === "number");
  assert(claims.exp - claims.iat <= 600);
  assert.deepEqual(jwtCall.body, {
    repositories: ["consumer"],
    permissions: {
      checks: "write",
      metadata: "read",
      pull_requests: "read",
    },
  });
  assert.match(
    calls.find((call) => call.path.endsWith("/collaborators/alice/permission"))
      ?.authorization ?? "",
    /^(?:bearer|token) consumer-token$/iu,
  );
  assert.match(
    calls.find(
      (call) => call.path === "/repos/Soulike/ai-review-workflow/installation",
    )?.authorization ?? "",
    new RegExp(`^bearer ${jwt.replaceAll(".", "\\.")}$`, "iu"),
  );
  assert.deepEqual(
    calls.find((call) => call.path === "/app/installations/20/access_tokens")
      ?.body,
    { repositories: ["ai-review-workflow"], permissions: { actions: "write" } },
  );
  const check = [...checks.values()][0];
  assert(check);
  assert.equal(check.name, "AI Review");
  assert.equal(check.head_sha, head);
  assert.equal(check.status, "in_progress");
  assert.equal(check.external_id, "ai-review:acme/consumer#42");
  assert.equal(
    check.details_url,
    "https://github.com/Soulike/ai-review-workflow/actions/workflows/app-review.yml",
  );
  assert.deepEqual(check.output, {
    title: "AI Review: queued",
    summary:
      "Preparing to dispatch the central AI review.\n\n[Open central workflow runs](https://github.com/Soulike/ai-review-workflow/actions/workflows/app-review.yml)",
  });
  const dispatch = calls.find((call) => call.path.endsWith("/dispatches"));
  assert(dispatch);
  assert.match(
    dispatch.authorization ?? "",
    /^(?:bearer|token) central-token$/iu,
  );
  assert.deepEqual(dispatch.body, {
    ref: "main",
    inputs: {
      repo: "acme/consumer",
      pr_number: "42",
      base_sha: base,
      head_sha: head,
      check_run_id: String(check.id),
      force_full: "false",
    },
  });
});

test("webhook fields cannot select the central target or grant consumer Actions write, even on a shared installation", async (t) => {
  const { calls, env } = await fakeGitHub(t, { centralInstallationId: 10 });
  const response = await worker.fetch(
    webhook(
      "pull_request",
      event("opened", {
        pull_request: pr(),
        repository: { ...repository, full_name: "attacker/other" },
        workflow: "attacker.yml",
        ref: "attacker",
        target_repository: "attacker/other",
        central_installation: { id: 999 },
      }),
    ),
    env,
  );
  assert.equal(response.status, 200);
  const tokenCalls = calls.filter((call) =>
    call.path.endsWith("/access_tokens"),
  );
  assert.deepEqual(
    tokenCalls.map((call) => call.path),
    [
      "/app/installations/10/access_tokens",
      "/app/installations/10/access_tokens",
    ],
  );
  assert.deepEqual(
    tokenCalls.map((call) => call.body),
    [
      {
        repositories: ["consumer"],
        permissions: {
          checks: "write",
          metadata: "read",
          pull_requests: "read",
        },
      },
      {
        repositories: ["ai-review-workflow"],
        permissions: { actions: "write" },
      },
    ],
  );
  assert.equal(
    calls.some(
      (call) => call.path === "/repos/Soulike/ai-review-workflow/installation",
    ),
    true,
  );
  const dispatch = calls.find((call) => call.path.endsWith("/dispatches"));
  assert(dispatch);
  assert.equal(
    dispatch.path,
    "/repos/Soulike/ai-review-workflow/actions/workflows/app-review.yml/dispatches",
  );
  assert.match(
    dispatch.authorization ?? "",
    /^(?:bearer|token) central-token$/iu,
  );
  assert.deepEqual(dispatch.body, {
    ref: "main",
    inputs: {
      repo: "acme/consumer",
      pr_number: "42",
      base_sha: base,
      head_sha: head,
      check_run_id: "100",
      force_full: "false",
    },
  });
  assert.equal(
    calls.some(
      (call) => call.path.includes("attacker") || call.path.includes("999"),
    ),
    false,
  );
});

test("fails closed when token acquisition fails without dispatch or a consumer Actions write token", async (t) => {
  const consumer = await fakeGitHub(t, { tokenStatus: 422 });
  const denied = await worker.fetch(
    webhook("pull_request", event("opened", { pull_request: pr() })),
    consumer.env,
  );
  assert.equal(denied.status, 502);
  assert.equal(consumer.checks.size, 0);
  assert.deepEqual(
    consumer.calls.map((call) => call.path),
    ["/app/installations/10/access_tokens"],
  );
  assert.deepEqual(consumer.calls[0]?.body, {
    repositories: ["consumer"],
    permissions: { checks: "write", metadata: "read", pull_requests: "read" },
  });
  for (const options of [
    { centralInstallationStatus: 404 },
    { centralTokenStatus: 422 },
  ]) {
    const central = await fakeGitHub(t, options);
    const failed = await worker.fetch(
      webhook("pull_request", event("opened", { pull_request: pr() })),
      central.env,
    );
    assert.equal(failed.status, 502);
    assert.equal(central.checks.get(100)?.conclusion, "failure");
    assert.equal(
      central.calls.some((call) => call.path.endsWith("/dispatches")),
      false,
    );
    assert.deepEqual(
      central.calls
        .filter((call) => call.path.endsWith("/access_tokens"))
        .map((call) => call.body),
      "centralInstallationStatus" in options
        ? [
            {
              repositories: ["consumer"],
              permissions: {
                checks: "write",
                metadata: "read",
                pull_requests: "read",
              },
            },
          ]
        : [
            {
              repositories: ["consumer"],
              permissions: {
                checks: "write",
                metadata: "read",
                pull_requests: "read",
              },
            },
            {
              repositories: ["ai-review-workflow"],
              permissions: { actions: "write" },
            },
          ],
    );
  }
});

test("rejects non-public repositories and collaborators without write access without creating checks", async (t) => {
  for (const permission of ["read", "triage", "none", null]) {
    const { calls, checks, env } = await fakeGitHub(t, { permission });
    const response = await worker.fetch(
      webhook("pull_request", event("opened", { pull_request: pr() })),
      env,
    );
    assert.equal(response.status, 403);
    assert.equal(checks.size, 0);
    assert.equal(
      calls.some((call) => call.path.endsWith("/dispatches")),
      false,
    );
  }
  for (const privateValue of [true, undefined, "false"]) {
    const { calls, env } = await fakeGitHub(t);
    const response = await worker.fetch(
      webhook(
        "pull_request",
        event("opened", {
          repository: { ...repository, private: privateValue },
          pull_request: pr(),
        }),
      ),
      env,
    );
    assert.equal(response.status, 403);
    assert.deepEqual(calls, []);
  }
});

test("admits admin and maintain roles and supports escaped PEM newlines and the API URL alias", async (t) => {
  for (const permission of ["admin", "maintain"]) {
    const fixture = await fakeGitHub(t, { permission });
    const { GITHUB_API_BASE_URL, ...env } = fixture.env;
    const response = await worker.fetch(
      webhook("pull_request", event("opened", { pull_request: pr() })),
      {
        ...env,
        GITHUB_APP_PRIVATE_KEY: keys.privateKey.replaceAll("\n", "\\n"),
        GITHUB_API_URL: GITHUB_API_BASE_URL,
      },
    );
    assert.equal(response.status, 200);
    assert.equal(
      fixture.calls.filter((call) => call.path.endsWith("/dispatches")).length,
      1,
    );
  }
});

test("routes collaborator PR lifecycle actions and ignores other actions", async (t) => {
  for (const action of [
    "opened",
    "reopened",
    "ready_for_review",
    "synchronize",
  ]) {
    const { calls, checks, env } = await fakeGitHub(t);
    const response = await worker.fetch(
      webhook(
        "pull_request",
        event(action, { pull_request: pr(), before: previous, after: head }),
      ),
      env,
    );
    assert.equal(response.status, 200);
    assert.equal([...checks.values()][0]?.status, "in_progress");
    assert.equal(
      calls.filter((call) => call.path.endsWith("/dispatches")).length,
      1,
    );
  }
  const { calls, env } = await fakeGitHub(t);
  for (const action of ["closed", "edited", "assigned"]) {
    const response = await worker.fetch(
      webhook("pull_request", event(action, { pull_request: pr() })),
      env,
    );
    assert.equal(response.status, 200);
  }
  assert.deepEqual(calls, []);
});

test("cancels only the App's active check runs for prior and current commits before dispatch", async (t) => {
  const owned = { slug: "ai-review", id: 123 };
  const { calls, checks, env } = await fakeGitHub(t, {
    runs: [
      { id: 1, sha: previous, name: "AI Review", status: "queued", app: owned },
      {
        id: 2,
        sha: head,
        name: "AI Review",
        status: "in_progress",
        app: owned,
      },
      {
        id: 3,
        sha: previous,
        name: "AI Review",
        status: "completed",
        app: owned,
      },
      {
        id: 4,
        sha: previous,
        name: "AI Review",
        status: "in_progress",
        app: { slug: "another-app", id: 999 },
      },
      {
        id: 5,
        sha: previous,
        name: "Other",
        status: "in_progress",
        app: owned,
      },
    ],
  });
  const response = await worker.fetch(
    webhook(
      "pull_request",
      event("synchronize", {
        pull_request: pr(),
        before: previous,
        after: head,
      }),
    ),
    env,
  );
  assert.equal(response.status, 200);
  assert.equal(checks.get(1)?.conclusion, "cancelled");
  assert.equal(checks.get(2)?.conclusion, "cancelled");
  assert.equal(checks.get(3)?.conclusion, undefined);
  assert.equal(checks.get(4)?.conclusion, undefined);
  assert.equal(checks.get(5)?.conclusion, undefined);
  const patches = calls
    .map((call, index) => ({ call, index }))
    .filter(({ call }) => call.method === "PATCH");
  const dispatchIndex = calls.findIndex((call) =>
    call.path.endsWith("/dispatches"),
  );
  assert.equal(patches.length, 2);
  assert(patches.every(({ index }) => index < dispatchIndex));
  assert.match(
    calls.find(
      (call) => call.method === "POST" && call.path.endsWith("/check-runs"),
    )?.authorization ?? "",
    /^(?:bearer|token) consumer-token$/iu,
  );
});

test("records non-passing draft status and never dispatches for draft PRs", async (t) => {
  for (const action of [
    "opened",
    "reopened",
    "converted_to_draft",
    "synchronize",
  ]) {
    const { calls, checks, env } = await fakeGitHub(t, {
      runs: [
        {
          id: 1,
          sha: head,
          name: "AI Review",
          status: "in_progress",
          app: { slug: "ai-review" },
        },
      ],
    });

    const response = await worker.fetch(
      webhook(
        "pull_request",
        event(action, { pull_request: pr({ draft: true }) }),
      ),
      env,
    );
    assert.equal(response.status, 200);
    const draft = [...checks.values()].find(
      (check) => check.status === "completed" && check.id !== 1,
    );
    assert(draft);
    assert.equal(draft.conclusion, "cancelled");
    assert.equal(draft.external_id, "ai-review:acme/consumer#42");
    assert.deepEqual(draft.output, {
      title: "Draft pull request",
      summary:
        "AI review is skipped for draft pull requests. Mark the pull request ready for review to run it.",
    });
    assert.equal(
      calls.some((call) => call.path.endsWith("/dispatches")),
      false,
    );
    assert.equal(checks.get(1)?.conclusion, "cancelled");
  }
});

test("untrusted pushes and draft events reconcile prior App checks without dispatching", async (t) => {
  for (const action of [
    "synchronize",
    "converted_to_draft",
    "opened",
    "reopened",
  ]) {
    const { calls, checks, env } = await fakeGitHub(t, {
      permission: "read",
      runs: [
        {
          id: 1,
          sha: previous,
          name: "AI Review",
          status: "in_progress",
          app: { slug: "ai-review" },
        },
      ],
    });
    const response = await worker.fetch(
      webhook(
        "pull_request",
        event(action, {
          pull_request: pr({ draft: action !== "synchronize" }),
          before: previous,
          after: head,
        }),
      ),
      env,
    );
    assert.equal(response.status, 403);
    assert.equal(checks.get(1)?.conclusion, "cancelled");
    assert.equal(
      calls.some((call) => call.path.endsWith("/dispatches")),
      false,
    );
    assert.equal(
      calls.filter(
        (call) => call.method === "POST" && call.path.endsWith("/check-runs"),
      ).length,
      action === "synchronize" ? 0 : 1,
    );
  }
});

test("every same-head replacement cancels old App checks before dispatch", async (t) => {
  for (const trigger of ["comment", "rerun", "opened"]) {
    const { calls, checks, env } = await fakeGitHub(t, {
      runs: [
        {
          id: 1,
          sha: head,
          name: "AI Review",
          status: "in_progress",
          app: { slug: "ai-review" },
        },
      ],
    });

    const request =
      trigger === "comment"
        ? webhook(
            "issue_comment",
            event("created", {
              issue: { number: 42, state: "open", pull_request: {} },
              comment: {
                body: "/review",
                user: { login: "alice", type: "User" },
              },
            }),
          )
        : trigger === "rerun"
          ? webhook(
              "check_run",
              event("rerequested", {
                check_run: {
                  name: "AI Review",
                  head_sha: head,
                  app: { id: 123, slug: "ai-review" },
                  check_suite: { pull_requests: [{ number: 42 }] },
                },
              }),
            )
          : webhook("pull_request", event("opened", { pull_request: pr() }));
    assert.equal((await worker.fetch(request, env)).status, 200);
    assert.equal(checks.get(1)?.conclusion, "cancelled");
    const patch = calls.findIndex((call) => call.method === "PATCH");
    const dispatch = calls.findIndex((call) =>
      call.path.endsWith("/dispatches"),
    );
    assert.ok(patch >= 0 && patch < dispatch);
  }
});

test("shared heads cannot supersede another PR's check or select its native rerun", async (t) => {
  const owned = { slug: "ai-review", id: 123 };
  const shared = await fakeGitHub(t, {
    runs: [
      {
        id: 1,
        sha: head,
        name: "AI Review",
        status: "in_progress",
        app: owned,
        external_id: "ai-review:acme/consumer#42",
      },
      {
        id: 2,
        sha: head,
        name: "AI Review",
        status: "in_progress",
        app: owned,
        external_id: "ai-review:acme/consumer#43",
      },
      {
        id: 3,
        sha: head,
        name: "AI Review",
        status: "in_progress",
        app: owned,
        external_id: "ai-review:other/consumer#42",
      },
    ],
    workflowRuns: [
      {
        id: 20,
        display_title: "AI Review acme/consumer#42 @ abc (1)",
        status: "in_progress",
      },
      {
        id: 21,
        display_title: "AI Review acme/consumer#43 @ abc (2)",
        status: "in_progress",
      },
    ],
  });
  const response = await worker.fetch(
    webhook(
      "pull_request",
      event("synchronize", {
        pull_request: pr(),
        before: previous,
        after: head,
      }),
    ),
    shared.env,
  );
  assert.equal(response.status, 200);
  assert.equal(shared.checks.get(1)?.conclusion, "cancelled");
  assert.equal(shared.checks.get(2)?.conclusion, undefined);
  assert.equal(shared.checks.get(3)?.conclusion, undefined);
  assert.deepEqual(
    shared.calls
      .filter((call) => call.path.endsWith("/cancel"))
      .map((call) => call.path),
    ["/repos/Soulike/ai-review-workflow/actions/runs/20/cancel"],
  );

  const rerun = await fakeGitHub(t, {
    pulls: { 42: pr(), 43: pr({ number: 43 }) },
    commitPulls: [pr(), pr({ number: 43 })],
  });
  const check = {
    name: "AI Review",
    head_sha: head,
    app: owned,
    external_id: "ai-review:acme/consumer#43",
    check_suite: { pull_requests: [{ number: 42 }, { number: 43 }] },
  };
  assert.equal(
    (
      await worker.fetch(
        webhook("check_run", event("rerequested", { check_run: check })),
        rerun.env,
      )
    ).status,
    200,
  );
  const dispatch = rerun.calls.find((call) =>
    call.path.endsWith("/dispatches"),
  );
  assert.ok(
    dispatch &&
      typeof dispatch.body === "object" &&
      dispatch.body !== null &&
      "inputs" in dispatch.body,
  );
  assert.ok(
    typeof dispatch.body.inputs === "object" &&
      dispatch.body.inputs !== null &&
      "pr_number" in dispatch.body.inputs,
  );
  assert.equal(dispatch.body.inputs.pr_number, "43");

  const ambiguous = await fakeGitHub(t, {
    commitPulls: [pr(), pr({ number: 43 })],
  });
  for (const candidate of [
    { ...check, external_id: undefined },
    { ...check, external_id: "ai-review:other/consumer#42" },
    { ...check, external_id: "ai-review:acme/consumer#42", head_sha: previous },
    {
      ...check,
      external_id: "ai-review:acme/consumer#42",
      head_sha: undefined,
    },
  ]) {
    assert.equal(
      (
        await worker.fetch(
          webhook("check_run", event("rerequested", { check_run: candidate })),
          ambiguous.env,
        )
      ).status,
      200,
    );
  }
  assert.equal(
    ambiguous.calls.some((call) => call.path.endsWith("/dispatches")),
    false,
  );
});

test("an untrusted push cancels the matching active central Actions run without selecting from event data", async (t) => {
  const { calls, checks, env } = await fakeGitHub(t, {
    permission: "read",
    runs: [
      {
        id: 1,
        sha: previous,
        name: "AI Review",
        status: "in_progress",
        app: { slug: "ai-review" },
      },
    ],
    workflowRuns: [
      {
        id: 20,
        display_title: "AI Review acme/consumer#42 @ abc (1)",
        status: "in_progress",
      },
      {
        id: 21,
        display_title: "AI Review acme/consumer#42 @ abc (11)",
        status: "in_progress",
      },
      {
        id: 22,
        display_title: "AI Review acme/consumer#42 @ abc (1)",
        status: "completed",
      },
    ],
  });
  const response = await worker.fetch(
    webhook(
      "pull_request",
      event("synchronize", {
        pull_request: pr(),
        before: previous,
        after: head,
        workflow: "evil.yml",
        ref: "evil",
      }),
    ),
    env,
  );
  assert.equal(response.status, 403);
  assert.equal(checks.get(1)?.conclusion, "cancelled");
  assert.deepEqual(
    calls
      .filter((call) => call.path.endsWith("/cancel"))
      .map((call) => call.path),
    ["/repos/Soulike/ai-review-workflow/actions/runs/20/cancel"],
  );
  assert.equal(
    calls.some((call) => call.path.endsWith("/dispatches")),
    false,
  );
});

test("routes exact comment commands and ignores bots, closed issues and unrelated comments", async (t) => {
  for (const [body, force] of [
    [" /review ", "false"],
    ["/review full\n", "true"],
  ]) {
    const { calls, env } = await fakeGitHub(t);
    const response = await worker.fetch(
      webhook(
        "issue_comment",
        event("created", {
          issue: { number: 42, state: "open", pull_request: {} },
          comment: { body, user: { login: "alice", type: "User" } },
        }),
      ),
      env,
    );
    assert.equal(response.status, 200);
    const dispatch = calls.find((call) => call.path.endsWith("/dispatches"));
    assert(
      dispatch &&
        typeof dispatch.body === "object" &&
        dispatch.body !== null &&
        "inputs" in dispatch.body,
    );
    assert.deepEqual(dispatch.body.inputs, {
      repo: "acme/consumer",
      pr_number: "42",
      base_sha: base,
      head_sha: head,
      check_run_id: "100",
      force_full: force,
    });
  }
  const ignored = [
    {
      action: "edited",
      comment: { body: "/review", user: { login: "alice", type: "User" } },
    },
    {
      action: "deleted",
      comment: { body: "/review full", user: { login: "alice", type: "User" } },
    },
    {
      action: "created",
      comment: {
        body: "/review",
        user: { login: "automation[bot]", type: "Bot" },
      },
    },
    {
      action: "created",
      comment: {
        body: "/review extra",
        user: { login: "alice", type: "User" },
      },
    },
    {
      action: "created",
      comment: {
        body: "/review full extra",
        user: { login: "alice", type: "User" },
      },
    },
    {
      action: "created",
      issue: { number: 42, state: "open" },
      comment: { body: "/review" },
    },
    {
      action: "created",
      issue: { number: 42, state: "closed", pull_request: {} },
      comment: { body: "/review" },
    },
  ];
  for (const scenario of ignored) {
    const { calls, env } = await fakeGitHub(t);
    const response = await worker.fetch(
      webhook(
        "issue_comment",
        event(scenario.action, {
          issue: { number: 42, state: "open", pull_request: {} },
          ...scenario,
        }),
      ),
      env,
    );
    assert.equal(response.status, 200);
    assert.deepEqual(calls, []);
  }
  for (const pull of [
    pr({ state: "closed" }),
    pr({ merged: true }),
    pr({ draft: true }),
  ]) {
    const { calls, env } = await fakeGitHub(t, { pull });
    const response = await worker.fetch(
      webhook(
        "issue_comment",
        event("created", {
          issue: { number: 42, state: "open", pull_request: {} },
          comment: { body: "/review", user: { login: "alice", type: "User" } },
        }),
      ),
      env,
    );
    assert.equal(response.status, 200);
    assert.equal(
      calls.some((call) => call.path.endsWith("/dispatches")),
      false,
    );
  }
});

test("native reruns only dispatch for the App's AI Review and an open non-draft PR", async (t) => {
  const { calls, env } = await fakeGitHub(t);
  const checkRun = {
    name: "AI Review",
    head_sha: head,
    app: { id: 123, slug: "ai-review" },
    check_suite: { pull_requests: [{ number: 42 }] },
  };
  const response = await worker.fetch(
    webhook("check_run", event("rerequested", { check_run: checkRun })),
    env,
  );
  assert.equal(response.status, 200);
  assert.equal(
    calls.filter((call) => call.path.endsWith("/dispatches")).length,
    1,
  );
  const foreign = await fakeGitHub(t);
  for (const check of [
    { ...checkRun, name: "Other" },
    { ...checkRun, app: { id: 999, slug: "another-app" } },
  ]) {
    const ignored = await worker.fetch(
      webhook("check_run", event("rerequested", { check_run: check })),
      foreign.env,
    );
    assert.equal(ignored.status, 200);
  }
  assert.deepEqual(foreign.calls, []);
  const fallback = await fakeGitHub(t);
  const withoutPulls = await worker.fetch(
    webhook(
      "check_run",
      event("rerequested", {
        check_run: { ...checkRun, check_suite: { pull_requests: [] } },
      }),
    ),
    fallback.env,
  );
  assert.equal(withoutPulls.status, 200);
  assert.equal(
    fallback.calls.filter(
      (call) => call.path === `/repos/acme/consumer/commits/${head}/pulls`,
    ).length,
    1,
  );
  assert.equal(
    fallback.calls.filter((call) => call.path.endsWith("/dispatches")).length,
    1,
  );
  const draft = await fakeGitHub(t, { pull: pr({ draft: true }) });
  const ignored = await worker.fetch(
    webhook("check_run", event("rerequested", { check_run: checkRun })),
    draft.env,
  );
  assert.equal(ignored.status, 200);
  assert.equal(
    draft.calls.some((call) => call.path.endsWith("/dispatches")),
    false,
  );
});

test("reconciles the exact created Check Run when dispatch fails and never dispatches when check creation fails", async (t) => {
  const failed = await fakeGitHub(t, { dispatchStatus: 503 });
  const response = await worker.fetch(
    webhook("pull_request", event("opened", { pull_request: pr() })),
    failed.env,
  );
  assert.equal(response.status, 502);
  const check = failed.checks.get(100);
  assert(check);
  assert.equal(check.status, "completed");
  assert.equal(check.conclusion, "failure");
  assert.deepEqual(check.output, {
    title: "AI review dispatch failed",
    summary:
      "The AI review could not be dispatched. Click Re-run on this Check Run or comment /review to retry.",
  });
  assert.equal(
    failed.calls.filter(
      (call) =>
        call.path === "/repos/acme/consumer/check-runs/100" &&
        call.method === "PATCH",
    ).length,
    1,
  );
  const noCheck = await fakeGitHub(t, { checkStatus: 503 });
  const rejected = await worker.fetch(
    webhook("pull_request", event("opened", { pull_request: pr() })),
    noCheck.env,
  );
  assert.equal(rejected.status, 502);
  assert.equal(
    noCheck.calls.some((call) => call.path.endsWith("/dispatches")),
    false,
  );
});

test("preserves Actions cancellation across webhook redelivery when central cancellation fails once", async (t) => {
  const { calls, checks, env } = await fakeGitHub(t, {
    permission: "read",
    cancelStatuses: [503, 202],
    runs: [
      {
        id: 1,
        sha: previous,
        name: "AI Review",
        status: "in_progress",
        app: { slug: "ai-review", id: 123 },
        external_id: "ai-review:acme/consumer#42",
      },
    ],
    workflowRuns: [
      {
        id: 20,
        display_title: "AI Review acme/consumer#42 @ abc (1)",
        status: "in_progress",
      },
    ],
  });
  const delivery = () =>
    webhook(
      "pull_request",
      event("synchronize", {
        pull_request: pr(),
        before: previous,
        after: head,
      }),
    );

  const first = await worker.fetch(delivery(), env);
  assert.equal(first.status, 502);
  assert.equal(checks.get(1)?.status, "in_progress");
  assert.equal(checks.get(1)?.conclusion, undefined);

  const retry = await worker.fetch(delivery(), env);
  assert.equal(retry.status, 403);
  assert.equal(checks.get(1)?.status, "completed");
  assert.equal(checks.get(1)?.conclusion, "cancelled");
  assert.deepEqual(
    calls
      .filter((call) => call.path.endsWith("/cancel"))
      .map((call) => call.path),
    [
      "/repos/Soulike/ai-review-workflow/actions/runs/20/cancel",
      "/repos/Soulike/ai-review-workflow/actions/runs/20/cancel",
    ],
  );
});

test("finishes paginating all queued workflow runs before cancelling matches", async (t) => {
  const filler = Array.from({ length: 99 }, (_, index) => ({
    id: 1000 + index,
    display_title: `AI Review acme/consumer#99 @ abc (${500 + index})`,
    status: "queued",
  }));
  const { calls, checks, env } = await fakeGitHub(t, {
    permission: "read",
    runs: [
      {
        id: 1,
        sha: previous,
        name: "AI Review",
        status: "queued",
        app: { slug: "ai-review", id: 123 },
        external_id: "ai-review:acme/consumer#42",
      },
    ],
    workflowRuns: [
      {
        id: 201,
        display_title: "AI Review acme/consumer#42 @ abc (1)",
        status: "queued",
      },
      ...filler,
      {
        id: 301,
        display_title: "AI Review acme/consumer#42 @ abc (1)",
        status: "queued",
      },
    ],
  });
  const response = await worker.fetch(
    webhook(
      "pull_request",
      event("synchronize", {
        pull_request: pr(),
        before: previous,
        after: head,
      }),
    ),
    env,
  );
  assert.equal(response.status, 403);
  assert.equal(checks.get(1)?.conclusion, "cancelled");
  const cancelledPaths = calls
    .filter((call) => call.path.endsWith("/cancel"))
    .map((call) => call.path);
  assert.deepEqual(cancelledPaths, [
    "/repos/Soulike/ai-review-workflow/actions/runs/201/cancel",
    "/repos/Soulike/ai-review-workflow/actions/runs/301/cancel",
  ]);
  const lastListIndex = calls.reduce(
    (latest, call, index) => (call.path.endsWith("/runs") ? index : latest),
    -1,
  );
  const firstCancelIndex = calls.findIndex((call) =>
    call.path.endsWith("/cancel"),
  );
  assert.ok(lastListIndex >= 0 && firstCancelIndex > lastListIndex);
});

test("ignores signed ping and installation lifecycle webhooks without contacting GitHub", async (t) => {
  const { calls, env } = await fakeGitHub(t);
  for (const [name, payload] of [
    ["ping", { zen: "Keep it logically awesome.", hook_id: 1 }],
    ["installation", { action: "created", installation: { id: 10 } }],
    [
      "installation_repositories",
      { action: "added", installation: { id: 10 }, repositories_added: [] },
    ],
  ] as const) {
    const ok = await worker.fetch(webhook(name, payload), env);
    assert.equal(ok.status, 200);
    const unsigned = await worker.fetch(
      signedRequest(JSON.stringify(payload), undefined, name),
      env,
    );
    assert.equal(unsigned.status, 400);
  }
  const missingRepo = await worker.fetch(
    webhook("pull_request", {
      action: "opened",
      installation: { id: 10 },
      sender: { login: "alice", type: "User" },
    }),
    env,
  );
  assert.equal(missingRepo.status, 403);
  assert.deepEqual(calls, []);
});
