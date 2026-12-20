import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import {
  appReviewOutcome,
  type AppReviewOutcomeInput,
} from "./app-review-outcome.ts";

const base: AppReviewOutcomeInput = {
  state: "ready",
  dispatchResult: "success",
  backend: "deepseek-web",
  deepseekResult: "success",
  tavilyResult: "skipped",
  error: "",
  errorCode: "",
  errorField: "",
  staleReason: "",
  resultFile: "",
};

test("only a completed selected engine can supply a validated verdict from its current-run artifact", async (t) => {
  const directory = await mkdtemp(
    path.join(process.cwd(), ".app-outcome-test-"),
  );
  t.after(() => rm(directory, { recursive: true, force: true }));
  const resultFile = path.join(directory, "review-result.json");
  await writeFile(resultFile, '{"verdict":"needs-change"}');
  assert.deepEqual(await appReviewOutcome({ ...base, resultFile }), {
    state: "ready",
    verdict: "needs-change",
  });
  assert.deepEqual(
    await appReviewOutcome({
      ...base,
      backend: "tavily",
      deepseekResult: "skipped",
      tavilyResult: "success",
      resultFile,
    }),
    { state: "ready", verdict: "needs-change" },
  );
  assert.deepEqual(
    await appReviewOutcome({ ...base, backend: "tavily", resultFile }),
    { state: "error", code: "engine" },
  );
  assert.deepEqual(
    await appReviewOutcome({ ...base, deepseekResult: "failure", resultFile }),
    { state: "error", code: "engine" },
  );
  assert.deepEqual(
    await appReviewOutcome({
      ...base,
      resultFile: path.join(directory, "missing"),
    }),
    { state: "error", code: "engine" },
  );
  await writeFile(resultFile, '{"verdict":"invalid"}');
  assert.deepEqual(await appReviewOutcome({ ...base, resultFile }), {
    state: "error",
    code: "engine",
  });
});

test("dispatch skips and failures remain distinct from engine failures", async () => {
  assert.deepEqual(
    await appReviewOutcome({ ...base, state: "stale", staleReason: "draft" }),
    { state: "stale", reason: "draft" },
  );
  assert.deepEqual(await appReviewOutcome({ ...base, state: "disabled" }), {
    state: "disabled",
  });

  assert.deepEqual(
    await appReviewOutcome({
      ...base,
      state: "error",
      errorCode: "invalid-config",
      errorField: "model",
      error: "invalid model",
    }),
    {
      state: "error",
      code: "invalid-config",
      field: "model",
      message: "invalid model",
    },
  );
  assert.deepEqual(
    await appReviewOutcome({
      ...base,
      state: "error",
      errorCode: "invalid-defaults",
    }),
    { state: "error", code: "dispatch", field: "", message: "" },
  );
  assert.deepEqual(
    await appReviewOutcome({ ...base, state: "", dispatchResult: "failure" }),
    { state: "error", code: "dispatch" },
  );
  assert.deepEqual(
    await appReviewOutcome({ ...base, deepseekResult: "cancelled" }),
    { state: "cancelled" },
  );
});

test("trusted stage failures keep their specific recovery instead of becoming engine failures", async () => {
  for (const [stage, expected] of [
    ["threat-detection", "threat-detection"],
    ["comment-memory", "comment-memory"],
    ["publication", "publication"],
    ["engine", "engine"],
    ["unavailable", "engine"],
  ] as const) {
    assert.deepEqual(
      await appReviewOutcome({
        ...base,
        deepseekResult: "failure",
        stageFailure: stage,
      }),
      { state: "error", code: expected },
    );
  }
});

test("carries an explicitly selected full mode without inventing one when absent", async (t) => {
  const directory = await mkdtemp(path.join(process.cwd(), ".app-mode-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const resultFile = path.join(directory, "result.json");
  await writeFile(resultFile, '{"verdict":"approved","mode":"full"}');
  assert.deepEqual(await appReviewOutcome({ ...base, resultFile }), {
    state: "ready",
    verdict: "approved",
    mode: "full",
  });
  await writeFile(resultFile, '{"verdict":"approved"}');
  assert.deepEqual(await appReviewOutcome({ ...base, resultFile }), {
    state: "ready",
    verdict: "approved",
  });
});
