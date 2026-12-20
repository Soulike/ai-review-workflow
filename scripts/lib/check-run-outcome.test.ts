import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import {
  checkRunOutcome,
  parseCheckRunCli,
  reportCheckRun,
} from "./check-run-outcome.ts";

const detailsUrl =
  "https://github.com/Soulike/ai-review-workflow/actions/runs/123";

test("only explicit full forcing derives mode; explicit full remains valid when forcing is false", () => {
  const input = {
    AI_REVIEW_REPOSITORY: "octo/repo",
    AI_REVIEW_CHECK_RUN_ID: "1",
    AI_REVIEW_TOKEN: "token",
    AI_REVIEW_DETAILS_URL: detailsUrl,
    AI_REVIEW_STATE: "ready",
    AI_REVIEW_VERDICT: "approved",
  };
  const parse = (env: NodeJS.ProcessEnv) => {
    const options = parseCheckRunCli([], env);
    assert.ok(options !== "help");
    return options.context?.mode;
  };
  assert.equal(parse({ ...input, AI_REVIEW_FORCE_FULL: "false" }), undefined);
  assert.equal(parse({ ...input, AI_REVIEW_FORCE_FULL: "true" }), "full");
  assert.equal(
    parse({ ...input, AI_REVIEW_FORCE_FULL: "false", AI_REVIEW_MODE: "full" }),
    "full",
  );
  assert.equal(
    parse({ ...input, AI_REVIEW_MODE: "incremental" }),
    "incremental",
  );
});

test("keeps safe multiline YAML diagnostics and the exact field in the user-facing failure", () => {
  const update = checkRunOutcome(
    {
      state: "error",
      code: "invalid-config",
      field: "YAML",
      message:
        "YAML in .github/ai-review.yml: malformed YAML: bad indentation\n  at line 2, column 3. Fix the YAML syntax.",
    },
    {},
    detailsUrl,
  );
  assert.equal(update.conclusion, "failure");
  assert.equal(
    update.output.title,
    "AI Review: invalid repository review configuration",
  );
  assert.match(
    update.output.summary,
    /Invalid field: YAML; YAML in \.github\/ai-review\.yml: malformed YAML: bad indentation at line 2, column 3/u,
  );
});

test("does not render credential values or unverified failure prose", () => {
  const update = checkRunOutcome(
    {
      state: "error",
      code: "invalid-config",
      field: "model",
      message: "model: secret=private-value",
    },
    {},
    detailsUrl,
  );
  assert.equal(update.conclusion, "failure");
  assert.match(
    update.output.summary,
    /Invalid field: model; validation failed/u,
  );
  assert.doesNotMatch(update.output.summary, /private-value/u);
});

test("escapes diagnostic field text and falls back safely for unsafe fields", () => {
  const escaped = checkRunOutcome(
    { state: "error", code: "invalid-config", field: "<script>" },
    {},
    detailsUrl,
  );
  assert.match(escaped.output.summary, /Invalid field: &lt;script&gt;/u);
  assert.equal(escaped.output.summary.includes("<"), false);
  assert.equal(escaped.output.summary.includes(">"), false);
  const unsafe = checkRunOutcome(
    {
      state: "error",
      code: "invalid-config",
      field: "ghp_privatevalue",
      message: 'Unknown key "ghp_privatevalue".',
    },
    {},
    detailsUrl,
  );
  assert.match(
    unsafe.output.summary,
    /Invalid field: configuration; validation failed/u,
  );
  assert.doesNotMatch(unsafe.output.summary, /privatevalue/u);
});

test("module writes only a pinned existing ID and accepts an enterprise API prefix", async (t) => {
  const requests: Array<{ method: string; url: string }> = [];
  const server = http.createServer((request, response) => {
    requests.push({ method: request.method ?? "", url: request.url ?? "" });
    response.writeHead(204);
    response.end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert(address !== null && typeof address === "object");
  t.after(
    () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  );
  const result = await reportCheckRun({
    repository: "octo/repo",
    checkRunId: 456,
    token: "installation-token",
    detailsUrl,
    apiBaseUrl: `http://127.0.0.1:${address.port}/api/v3/`,
    outcome: { state: "ready", verdict: "needs-change" },
  });
  assert.equal(result.conclusion, "failure");
  assert.deepEqual(requests, [
    { method: "PATCH", url: "/api/v3/repos/octo/repo/check-runs/456" },
  ]);
});
