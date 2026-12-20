import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { isMap, isScalar, isSeq, parseDocument } from "yaml";

const root = new URL("../../", import.meta.url);

async function readWorkflow(file: string) {
  return parseDocument(
    await readFile(new URL(`.github/workflows/${file}`, root), "utf8"),
  );
}

async function readManifest(file: string): Promise<unknown> {
  return JSON.parse(await readFile(new URL(file, root), "utf8"));
}

function property(value: unknown, key: string): unknown {
  assert.ok(typeof value === "object" && value !== null);
  assert.ok(key in value, `Expected property: ${key}`);
  return Reflect.get(value, key);
}

function sequence(value: unknown): unknown[] {
  assert.ok(isSeq(value));
  return value.items.map((item) => (isScalar(item) ? item.value : item));
}

test("Worker deployment triggers only for main pushes to Worker inputs or manual dispatch", async () => {
  const workflow = await readWorkflow("deploy-worker.yml");
  const events = workflow.getIn(["on"]);
  assert.ok(isMap(events));
  assert.deepEqual(
    events.items.map(({ key }) => String(key)),
    ["push", "workflow_dispatch"],
  );
  assert.deepEqual(sequence(workflow.getIn(["on", "push", "branches"])), [
    "main",
  ]);
  assert.deepEqual(sequence(workflow.getIn(["on", "push", "paths"])), [
    "worker/**",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    ".github/workflows/deploy-worker.yml",
  ]);
  assert.equal(workflow.getIn(["concurrency", "cancel-in-progress"]), false);
});

test("Worker deployment requires successful checks and scopes Cloudflare credentials to deployment", async () => {
  const workflow = await readWorkflow("deploy-worker.yml");
  assert.equal(workflow.getIn(["permissions", "contents"]), "read");
  assert.equal(
    workflow.getIn(["jobs", "check", "if"]),
    "github.ref == 'refs/heads/main'",
  );
  assert.equal(
    workflow.getIn(["jobs", "deploy", "if"]),
    "github.ref == 'refs/heads/main'",
  );
  assert.deepEqual(sequence(workflow.getIn(["jobs", "deploy", "needs"])), [
    "check",
  ]);

  const checks = workflow.getIn(["jobs", "check", "steps"]);
  assert.ok(isSeq(checks));
  assert.ok(
    checks.items.some(
      (step) => isMap(step) && step.get("run") === "pnpm worker:check",
    ),
    "Worker checks must execute in the prerequisite job",
  );

  const deployment = workflow.getIn(["jobs", "deploy", "steps"]);
  assert.ok(isSeq(deployment));
  const deploySteps = deployment.items.filter(
    (step) => isMap(step) && step.get("run") === "pnpm --dir worker run deploy",
  );
  assert.equal(deploySteps.length, 1);
  const deployStep = deploySteps[0];
  assert.ok(isMap(deployStep));
  const deployEnv = deployStep.get("env");
  assert.ok(isMap(deployEnv));
  assert.deepEqual(deployEnv.toJSON(), {
    CLOUDFLARE_API_TOKEN: "${{ secrets.CLOUDFLARE_API_TOKEN }}",
    CLOUDFLARE_ACCOUNT_ID: "${{ secrets.CLOUDFLARE_ACCOUNT_ID }}",
  });
  assert.ok(
    deployment.items.some(
      (step) =>
        isMap(step) &&
        step.get("run") === "pnpm install --frozen-lockfile --ignore-scripts",
    ),
    "Deployment must install locked Worker tooling",
  );

  for (const job of ["check", "deploy"]) {
    const steps = workflow.getIn(["jobs", job, "steps"]);
    assert.ok(isSeq(steps));
    for (const step of steps.items) {
      assert.ok(isMap(step));
      if (step !== deployStep) {
        assert.doesNotMatch(
          JSON.stringify(step.get("env") ?? {}),
          /CLOUDFLARE/u,
        );
      }
      const action = step.get("uses");
      if (
        typeof action === "string" &&
        action.startsWith("actions/checkout@")
      ) {
        assert.equal(step.getIn(["with", "persist-credentials"]), false);
      }
    }
    assert.doesNotMatch(
      JSON.stringify(workflow.getIn(["jobs", job, "env"]) ?? {}),
      /CLOUDFLARE/u,
    );
  }
  assert.doesNotMatch(
    JSON.stringify(workflow.getIn(["env"]) ?? {}),
    /CLOUDFLARE/u,
  );
});

test("root and pull-request checks run the isolated Worker checks without adding its tooling to production dependencies", async () => {
  const rootManifest = await readManifest("package.json");
  const workerManifest = await readManifest("worker/package.json");
  const rootScripts = property(rootManifest, "scripts");
  const workerScripts = property(workerManifest, "scripts");
  const rootCheck = property(rootScripts, "check");
  assert.ok(typeof rootCheck === "string");
  assert.ok(
    rootCheck
      .split("&&")
      .map((command) => command.trim())
      .includes("pnpm worker:check"),
  );
  assert.match(
    String(property(rootScripts, "worker:check")),
    /^pnpm .*--dir worker .*run check$/u,
  );

  const workerCheck = property(workerScripts, "check");
  assert.ok(typeof workerCheck === "string");
  for (const command of ["typecheck", "lint", "format:check", "test"]) {
    assert.ok(property(workerScripts, command));
    assert.ok(
      workerCheck
        .split("&&")
        .map((command) => command.trim())
        .includes(`pnpm ${command}`),
      `Worker aggregate must run ${command}`,
    );
  }
  assert.ok(property(property(workerManifest, "devDependencies"), "wrangler"));
  assert.ok(property(property(workerManifest, "devDependencies"), "prettier"));
  const production = property(rootManifest, "dependencies");
  assert.ok(typeof production === "object" && production !== null);
  for (const dependency of ["wrangler", "@cloudflare/workers-types"]) {
    assert.equal(dependency in production, false, dependency);
  }

  const ci = await readWorkflow("ci.yml");
  const events = ci.getIn(["on"]);
  assert.ok(isMap(events) && events.has("pull_request"));
  assert.doesNotMatch(JSON.stringify(ci.toJSON()), /CLOUDFLARE/u);
  const steps = ci.getIn(["jobs", "check", "steps"]);
  assert.ok(isSeq(steps));
  assert.ok(
    steps.items.some((step) => isMap(step) && step.get("run") === "pnpm check"),
    "Pull-request CI must run the aggregate root check",
  );
  assert.ok(
    steps.items.some(
      (step) =>
        isMap(step) &&
        step.get("run") === "pnpm install --frozen-lockfile --ignore-scripts",
    ),
    "Pull-request CI must install the workspace's locked dependencies",
  );
});
