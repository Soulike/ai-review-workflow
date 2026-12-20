import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { VFile } from "vfile";
import { matter } from "vfile-matter";
import { Document, isMap, isScalar, isSeq, parseDocument } from "yaml";
import { parseCheckRunCli } from "../../scripts/lib/check-run-outcome.ts";

const root = new URL("../../", import.meta.url);
const engines = ["deepseek-web", "tavily"] as const;

function source(markdown: string): { config: Document; body: string } {
  const file = new VFile(markdown);
  matter(file, { strip: true });
  assert.ok(file.data.matter);
  return { config: new Document(file.data.matter), body: String(file) };
}

async function readWorkflow(name: string): Promise<Document> {
  return parseDocument(
    await readFile(new URL(`.github/workflows/${name}`, root), "utf8"),
  );
}

async function readSource(backend: (typeof engines)[number]) {
  return source(
    await readFile(
      new URL(`.github/workflows/app-review-${backend}.md`, root),
      "utf8",
    ),
  );
}

function step(job: unknown, name: string): unknown {
  assert.ok(isSeq(job));
  return job.items.find((item) => isMap(item) && item.get("name") === name);
}

test("App dispatch forwards trusted identities, configuration and backend selection with per-PR cancellation", async () => {
  const outer = await readWorkflow("app-review.yml");
  assert.equal(
    outer.getIn(["on", "workflow_dispatch", "inputs", "repo", "type"]),
    "string",
  );
  for (const input of [
    "pr_number",
    "base_sha",
    "head_sha",
    "check_run_id",
    "force_full",
  ]) {
    assert.equal(
      outer.getIn(["on", "workflow_dispatch", "inputs", input, "required"]),
      true,
    );
  }
  assert.equal(
    outer.getIn(["concurrency", "group"]),
    "app-review-${{ inputs.repo }}-${{ inputs.pr_number }}-${{ inputs.check_run_id }}",
  );
  assert.equal(outer.getIn(["concurrency", "cancel-in-progress"]), false);
  assert.deepEqual(outer.toJS().permissions, {});
  const report = outer.getIn(["jobs", "report_check_run", "needs"]);
  assert.ok(isSeq(report));
  assert.deepEqual(report.toJS(outer), [
    "prepare_dispatch",
    "engine_deepseek_web",
    "engine_tavily",
  ]);
  assert.equal(outer.getIn(["jobs", "report_check_run", "if"]), "always()");
  for (const backend of engines) {
    const job =
      backend === "deepseek-web" ? "engine_deepseek_web" : "engine_tavily";
    const call = outer.getIn(["jobs", job]);
    assert.ok(isMap(call));
    assert.equal(
      call.get("uses"),
      `./.github/workflows/app-review-${backend}.lock.yml`,
    );
    assert.equal(
      call.get("if"),
      `needs.prepare_dispatch.outputs.state == 'ready' && needs.prepare_dispatch.outputs.search_backend == '${backend}'`,
    );
    assert.equal(
      call.getIn(["concurrency", "group"]),
      "app-review-engine-${{ inputs.repo }}-${{ inputs.pr_number }}",
    );
    assert.equal(call.getIn(["concurrency", "cancel-in-progress"]), true);
    for (const input of [
      "repo",
      "repo_owner",
      "repo_name",
      "pr_number",
      "base_sha",
      "head_sha",
      "model",
      "reasoning-effort",
      "review-prompt-path",
      "checklists-path",
      "network_allowed",
      "force-full",
    ]) {
      const source =
        input === "repo_owner" || input === "repo_name"
          ? input
          : input.replaceAll("-", "_");
      assert.equal(
        call.getIn(["with", input]),
        input === "force-full"
          ? "${{ fromJSON(needs.prepare_dispatch.outputs.force_full) }}"
          : `\${{ ${source === "repo" || source === "pr_number" || source === "base_sha" || source === "head_sha" ? "inputs" : "needs.prepare_dispatch.outputs"}.${source} }}`,
      );
    }
    assert.equal(call.getIn(["permissions", "copilot-requests"]), "write");
    assert.equal(call.getIn(["permissions", "contents"]), "read");
    assert.equal(call.getIn(["permissions", "issues"]), "write");
    assert.equal(call.getIn(["permissions", "pull-requests"]), "write");
  }
});

test("a stale older dispatch cannot cancel the newer dispatch before freshness admission", async () => {
  const outer = await readWorkflow("app-review.yml");
  const group = (value: unknown, head: string, check: string): string => {
    assert.equal(typeof value, "string");
    return String(value)
      .replace("${{ inputs.repo }}", "acme/consumer")
      .replace("${{ inputs.pr_number }}", "42")
      .replace("${{ inputs.head_sha }}", head)
      .replace("${{ inputs.check_run_id }}", check);
  };
  const dispatch = outer.getIn(["concurrency", "group"]);
  assert.notEqual(group(dispatch, "A", "100"), group(dispatch, "B", "101"));
  assert.equal(outer.getIn(["concurrency", "cancel-in-progress"]), false);
  for (const job of ["engine_deepseek_web", "engine_tavily"]) {
    const engine = outer.getIn(["jobs", job]);
    assert.ok(isMap(engine));
    assert.equal(
      group(engine.getIn(["concurrency", "group"]), "A", "100"),
      group(engine.getIn(["concurrency", "group"]), "B", "101"),
    );
    assert.equal(engine.getIn(["concurrency", "cancel-in-progress"]), true);
    assert.match(String(engine.get("if")), /state == 'ready'/u);
  }
  assert.equal(outer.getIn(["jobs", "report_check_run", "if"]), "always()");
});

test("App engines preserve native v1.2.2 scoping, backend parity and output transport", async () => {
  const parsed = await Promise.all(engines.map(readSource));
  const [deepseek, tavily] = parsed;
  assert.ok(deepseek && tavily);
  for (const field of [
    ["name"],
    ["mcp-servers"],
    ["network", "allowed"],
    ["on", "workflow_call", "secrets"],
  ]) {
    assert.ok(deepseek.config.deleteIn(field));
    assert.ok(tavily.config.deleteIn(field));
  }
  assert.deepEqual(deepseek.config.toJS(), tavily.config.toJS());
  assert.equal(deepseek.body, tavily.body);
  const shared = source(
    await readFile(
      new URL(".github/workflows/shared/app-review-core.md", root),
      "utf8",
    ),
  ).config;
  for (const backend of engines) {
    const authored = await readSource(backend);
    const compiled = await readWorkflow(`app-review-${backend}.lock.yml`);
    assert.match(
      await readFile(
        new URL(`.github/workflows/app-review-${backend}.lock.yml`, root),
        "utf8",
      ),
      /compiler_version":"v1\.2\.2"/u,
    );
    assert.equal(authored.config.getIn(["network", "allowed-input"]), true);
    assert.equal(
      compiled.getIn([
        "on",
        "workflow_call",
        "inputs",
        "network_allowed",
        "type",
      ]),
      "string",
    );
    assert.equal(
      shared.getIn(["tools", "github", "github-app", "owner"]),
      "${{ inputs.repo_owner }}",
    );
    assert.deepEqual(shared.toJS().tools.github["github-app"].repositories, [
      "${{ inputs.repo_name }}",
    ]);
    assert.equal(
      shared.getIn(["safe-outputs", "github-app", "owner"]),
      "${{ inputs.repo_owner }}",
    );
    assert.deepEqual(shared.toJS()["safe-outputs"]["github-app"].repositories, [
      "${{ inputs.repo_name }}",
    ]);
    assert.equal(
      compiled.getIn(["jobs", "agent", "permissions", "contents"]),
      "read",
    );
    assert.equal(authored.config.getIn(["on", "roles"]), "all");
    const preActivation = compiled.getIn(["jobs", "pre_activation", "steps"]);
    assert.ok(isSeq(preActivation));
    assert.ok(
      !preActivation.items.some(
        (item: unknown) => isMap(item) && item.get("id") === "check_membership",
      ),
    );
    assert.equal(
      compiled.getIn(["jobs", "pre_activation", "outputs", "activated"]),
      "true",
    );
    const agentSteps = compiled.getIn(["jobs", "agent", "steps"]);
    assert.ok(isSeq(agentSteps));
    const consumerCheckout = step(
      agentSteps,
      "Check out the exact consumer base",
    );
    const workflowCheckout = step(
      agentSteps,
      "Check out workflow implementation",
    );
    assert.ok(isMap(consumerCheckout) && isMap(workflowCheckout));
    assert.equal(
      consumerCheckout.getIn(["with", "repository"]),
      "${{ inputs.repo }}",
    );
    assert.equal(
      consumerCheckout.getIn(["with", "ref"]),
      "${{ inputs.base_sha }}",
    );
    assert.equal(consumerCheckout.getIn(["with", "path"]), "consumer");
    assert.equal(
      consumerCheckout.getIn(["with", "token"]),
      "${{ steps.github-mcp-app-token.outputs.token }}",
    );
    assert.equal(workflowCheckout.getIn(["with", "path"]), "workflow");
    assert.equal(
      workflowCheckout.getIn(["with", "repository"]),
      "${{ job.workflow_repository }}",
    );
    assert.ok(
      !agentSteps.items.some(
        (item: unknown) =>
          isMap(item) &&
          item.get("name") === "Check out trusted root instructions",
      ),
    );
    const prepare = step(agentSteps, "Prepare trusted review evidence");
    assert.ok(isMap(prepare));
    assert.equal(
      prepare.get("run"),
      'node workflow/scripts/prepare-review.ts --repository-root consumer --workspace-root "$GITHUB_WORKSPACE" --skip-comment-memory',
    );
    assert.equal(
      prepare.getIn(["env", "GITHUB_REPOSITORY"]),
      "${{ inputs.repo }}",
    );
    assert.equal(
      prepare.getIn(["env", "AI_REVIEW_BASE_SHA"]),
      "${{ inputs.base_sha }}",
    );
    assert.equal(
      prepare.getIn(["env", "AI_REVIEW_HEAD_SHA"]),
      "${{ inputs.head_sha }}",
    );
    assert.equal(
      prepare.getIn(["env", "AI_REVIEW_PR_NUMBER"]),
      "${{ inputs.pr_number }}",
    );
    assert.equal(
      prepare.getIn(["env", "AI_REVIEW_TRUSTED_BOT_LOGIN"]),
      "${{ vars.AI_REVIEW_APP_SLUG }}[bot]",
    );
    assert.equal(
      prepare.getIn(["env", "AI_REVIEW_FORCE_FULL"]),
      "${{ inputs.force-full }}",
    );
    const mint = step(agentSteps, "Generate GitHub App token");
    assert.ok(isMap(mint));
    assert.equal(mint.getIn(["with", "permission-contents"]), "read");
    assert.ok(!mint.hasIn(["with", "permission-contents-write"]));
    assert.equal(mint.getIn(["with", "skip-token-revoke"]), false);
    const agentToken = mint.get("with");
    assert.ok(isMap(agentToken));
    for (const entry of agentToken.items) {
      if (
        isScalar(entry.key) &&
        typeof entry.key.value === "string" &&
        entry.key.value.startsWith("permission-")
      ) {
        assert.ok(isScalar(entry.value));
        assert.equal(entry.value.value, "read");
      }
    }
    const hydrate = step(
      agentSteps,
      "Hydrate consumer comment memory with the scoped App token",
    );
    assert.ok(isMap(hydrate));
    assert.equal(
      hydrate.getIn(["with", "github-token"]),
      "${{ steps.github-mcp-app-token.outputs.token }}",
    );
    const safeSteps = compiled.getIn(["jobs", "safe_outputs", "steps"]);
    assert.ok(isSeq(safeSteps));
    assert.ok(
      safeSteps.items.some(
        (item) =>
          isMap(item) &&
          item.getIn(["with", "permission-issues"]) === "write" &&
          item.getIn(["with", "permission-pull-requests"]) === "write" &&
          !item.hasIn(["with", "permission-contents"]),
      ),
    );
    assert.equal(
      compiled.getIn(["jobs", "safe_outputs", "permissions", "contents"]),
      undefined,
    );
    assert.equal(
      compiled.getIn(["jobs", "safe_outputs", "permissions", "issues"]),
      "write",
    );
    assert.equal(
      compiled.getIn(["jobs", "safe_outputs", "permissions", "pull-requests"]),
      "write",
    );
    assert.deepEqual(shared.toJS().tools["comment-memory"]["allowed-repos"], [
      "${{ inputs.repo }}",
    ]);
    assert.equal(
      shared.getIn(["safe-outputs", "add-comment", "target-repo"]),
      "${{ inputs.repo }}",
    );
    assert.equal(
      shared.getIn(["safe-outputs", "add-comment", "target"]),
      "${{ inputs.pr_number }}",
    );
    assert.equal(
      shared.getIn(["safe-outputs", "add-comment", "discussions"]),
      false,
    );
    const processOutputs = step(safeSteps, "Process Safe Outputs");
    assert.ok(isMap(processOutputs));
    const handlers = JSON.parse(
      String(
        processOutputs.getIn(["env", "GH_AW_SAFE_OUTPUTS_HANDLER_CONFIG"]),
      ),
    );
    assert.equal(handlers.comment_memory["target-repo"], "${{ inputs.repo }}");
    assert.equal(handlers.comment_memory.target, "${{ inputs.pr_number }}");
    assert.equal(
      handlers.submit_pull_request_review.commit_id,
      "${{ inputs.head_sha }}",
    );
    assert.deepEqual(handlers.submit_pull_request_review.allowed_events, [
      "COMMENT",
    ]);
    for (const key of [
      "create-pull-request-review-comment",
      "submit-pull-request-review",
    ]) {
      assert.equal(
        shared.getIn(["safe-outputs", key, "target-repo"]),
        "${{ inputs.repo }}",
      );
      assert.equal(
        shared.getIn(["safe-outputs", key, "target"]),
        "${{ inputs.pr_number }}",
      );
      assert.equal(
        shared.getIn(["safe-outputs", key, "commit-id"]),
        "${{ inputs.head_sha }}",
      );
    }
    assert.deepEqual(
      shared.toJS()["safe-outputs"]["submit-pull-request-review"][
        "allowed-events"
      ],
      ["COMMENT"],
    );
    assert.equal(
      shared.getIn(["tools", "comment-memory", "target-repo"]),
      "${{ inputs.repo }}",
    );
    assert.equal(
      shared.getIn(["tools", "comment-memory", "target"]),
      "${{ inputs.pr_number }}",
    );
    const record = compiled.getIn(["jobs", "record_review_verdict", "steps"]);
    assert.ok(isSeq(record));
    assert.ok(
      record.items.some(
        (item) =>
          isMap(item) &&
          item.getIn(["with", "name"]) ===
            "${{ needs.agent.outputs.artifact_prefix }}review-result",
      ),
    );
    assert.equal(compiled.toJS().jobs.detection.needs[0], "activation");
    assert.equal(compiled.getIn(["jobs", "ai_review_gate", "if"]), "always()");
  }
});

test("App reporter retrieves only the selected run artifact and uses a checks-scoped App token", async () => {
  const outer = await readWorkflow("app-review.yml");
  const report = outer.getIn(["jobs", "report_check_run"]);
  assert.ok(isMap(report));
  const download = step(
    report.get("steps"),
    "Download selected engine verdict",
  );
  assert.ok(isMap(download));
  assert.equal(
    download.getIn(["with", "name"]),
    "${{ steps.artifact.outputs.name }}",
  );
  assert.ok(!download.hasIn(["with", "run-id"]));
  assert.ok(!download.hasIn(["with", "github-token"]));
  const locate = step(report.get("steps"), "Locate selected engine verdict");
  assert.ok(isMap(locate));
  assert.equal(locate.getIn(["env", "GH_TOKEN"]), "${{ github.token }}");
  assert.match(
    String(locate.get("run")),
    /actions\/runs\/\$\{GITHUB_RUN_ID\}\/artifacts/u,
  );
  const mint = step(report.get("steps"), "Mint consumer Check Run token");
  assert.ok(isMap(mint));
  assert.equal(mint.getIn(["with", "permission-checks"]), "write");
  assert.ok(!mint.hasIn(["with", "permission-contents"]));
  const command = step(
    report.get("steps"),
    "Report consumer AI Review Check Run",
  );
  assert.ok(isMap(command));
  assert.equal(command.get("run"), "node scripts/report-check-run.ts");
  assert.equal(
    command.getIn(["env", "AI_REVIEW_TOKEN"]),
    "${{ steps.app-token.outputs.token }}",
  );
  assert.equal(
    command.getIn(["env", "AI_REVIEW_DETAILS_URL"]),
    "https://github.com/${{ github.repository }}/actions/runs/${{ github.run_id }}",
  );
  const stage = step(report.get("steps"), "Classify selected engine failure");
  const outcome = step(
    report.get("steps"),
    "Resolve consumer reporting outcome",
  );
  assert.ok(isMap(stage) && isMap(outcome));
  assert.equal(stage.get("run"), "node scripts/engine-stage.ts");
  assert.equal(stage.getIn(["env", "GH_TOKEN"]), "${{ github.token }}");
  assert.equal(
    outcome.getIn(["env", "AI_REVIEW_STAGE_FAILURE"]),
    "${{ steps.stage.outputs.stage }}",
  );
  assert.equal(
    command.getIn(["env", "AI_REVIEW_MODE"]),
    "${{ steps.outcome.outputs.mode }}",
  );
  const steps = report.get("steps");
  assert.ok(isSeq(steps));
  assert.ok(steps.items.indexOf(stage) < steps.items.indexOf(outcome));
  const reportEnv = command.get("env");
  assert.ok(isMap(reportEnv));
  const evaluateExpression = (
    raw: string,
    outputs: Record<string, string>,
  ): string => {
    const inner = /^\$\{\{\s*([\s\S]+?)\s*\}\}$/u.exec(raw)?.[1];
    assert.ok(inner !== undefined, `Expected expression: ${raw}`);
    const resolve = (expr: string): string | boolean => {
      const trimmed = expr.trim();
      if (trimmed.startsWith("(") && trimmed.endsWith(")")) {
        let depth = 0;
        let wrapsAll = true;
        for (let i = 0; i < trimmed.length - 1; i++) {
          if (trimmed[i] === "(") depth++;
          else if (trimmed[i] === ")") depth--;
          if (depth === 0) {
            wrapsAll = false;
            break;
          }
        }
        if (wrapsAll) return resolve(trimmed.slice(1, -1));
      }
      const splitTopLevel = (operator: "||" | "&&" | "=="): string[] | null => {
        let depth = 0;
        let inQuote = false;
        for (let i = 0; i <= trimmed.length - operator.length; i++) {
          const ch = trimmed[i];
          if (ch === "'") inQuote = !inQuote;
          else if (!inQuote && ch === "(") depth++;
          else if (!inQuote && ch === ")") depth--;
          else if (
            !inQuote &&
            depth === 0 &&
            trimmed.slice(i, i + operator.length) === operator
          ) {
            return [trimmed.slice(0, i), trimmed.slice(i + operator.length)];
          }
        }
        return null;
      };
      const orParts = splitTopLevel("||");
      if (orParts) {
        const left = resolve(orParts[0] ?? "");
        return left ? left : resolve(orParts[1] ?? "");
      }
      const andParts = splitTopLevel("&&");
      if (andParts) {
        const left = resolve(andParts[0] ?? "");
        return left ? resolve(andParts[1] ?? "") : false;
      }
      const eqParts = splitTopLevel("==");
      if (eqParts) {
        return resolve(eqParts[0] ?? "") === resolve(eqParts[1] ?? "");
      }
      const literal = /^'([^']*)'$/u.exec(trimmed);
      if (literal) return literal[1] ?? "";
      const ref = /^steps\.outcome\.outputs\.([a-z_]+)$/u.exec(trimmed);
      if (ref) return outputs[ref[1] ?? ""] ?? "";
      throw new Error(`Unsupported workflow expression fragment: ${trimmed}`);
    };
    const evaluated = resolve(inner);
    return typeof evaluated === "string" ? evaluated : "";
  };
  const directory = await mkdtemp(
    path.join(process.cwd(), ".app-report-test-"),
  );
  try {
    for (const verdict of ["approved", "needs-change"] as const) {
      const resultFile = path.join(directory, `${verdict}.json`);
      const githubOutput = path.join(directory, `${verdict}.out`);
      await writeFile(
        resultFile,
        JSON.stringify({ verdict, mode: "incremental" }),
      );
      await writeFile(githubOutput, "");
      const outcomeRun = spawnSync(
        process.execPath,
        [new URL("scripts/app-review-outcome.ts", root).pathname],
        {
          encoding: "utf8",
          env: {
            GITHUB_OUTPUT: githubOutput,
            AI_REVIEW_STATE: "ready",
            AI_REVIEW_DISPATCH_RESULT: "success",
            AI_REVIEW_BACKEND: "deepseek-web",
            AI_REVIEW_DEEPSEEK_RESULT: "success",
            AI_REVIEW_TAVILY_RESULT: "skipped",
            AI_REVIEW_RESULT_FILE: resultFile,
          },
        },
      );
      assert.equal(outcomeRun.status, 0, outcomeRun.stderr);
      const outputs = Object.fromEntries(
        (await readFile(githubOutput, "utf8"))
          .trim()
          .split("\n")
          .map((line) => {
            const idx = line.indexOf("=");
            return [line.slice(0, idx), line.slice(idx + 1)];
          }),
      );
      const evaluatedEnv: NodeJS.ProcessEnv = {
        AI_REVIEW_TOKEN: "installation-token",
        AI_REVIEW_REPOSITORY: "octo/repo",
        AI_REVIEW_CHECK_RUN_ID: "456",
        AI_REVIEW_STATE: evaluateExpression(
          String(reportEnv.get("AI_REVIEW_STATE")),
          outputs,
        ),
        AI_REVIEW_VERDICT: evaluateExpression(
          String(reportEnv.get("AI_REVIEW_VERDICT")),
          outputs,
        ),
        AI_REVIEW_ERROR: evaluateExpression(
          String(reportEnv.get("AI_REVIEW_ERROR")),
          outputs,
        ),
        AI_REVIEW_ERROR_CODE: evaluateExpression(
          String(reportEnv.get("AI_REVIEW_ERROR_CODE")),
          outputs,
        ),
        AI_REVIEW_ERROR_FIELD: evaluateExpression(
          String(reportEnv.get("AI_REVIEW_ERROR_FIELD")),
          outputs,
        ),
        AI_REVIEW_STALE_REASON: evaluateExpression(
          String(reportEnv.get("AI_REVIEW_STALE_REASON")),
          outputs,
        ),
        AI_REVIEW_MODE: evaluateExpression(
          String(reportEnv.get("AI_REVIEW_MODE")),
          outputs,
        ),
        AI_REVIEW_FORCE_FULL: "false",
        AI_REVIEW_MODEL: "gpt-6.1-sol",
        AI_REVIEW_DETAILS_URL:
          "https://github.com/Soulike/ai-review-workflow/actions/runs/123",
      };
      const parsed = parseCheckRunCli([], evaluatedEnv);
      assert.ok(parsed !== "help");
      assert.deepEqual(parsed.outcome, { state: "ready", verdict });
    }
    const missingOutputs = parseCheckRunCli([], {
      AI_REVIEW_TOKEN: "installation-token",
      AI_REVIEW_REPOSITORY: "octo/repo",
      AI_REVIEW_CHECK_RUN_ID: "456",
      AI_REVIEW_STATE: evaluateExpression(
        String(reportEnv.get("AI_REVIEW_STATE")),
        {},
      ),
      AI_REVIEW_ERROR_CODE: evaluateExpression(
        String(reportEnv.get("AI_REVIEW_ERROR_CODE")),
        {},
      ),
      AI_REVIEW_DETAILS_URL:
        "https://github.com/Soulike/ai-review-workflow/actions/runs/123",
    });
    assert.ok(missingOutputs !== "help");
    assert.deepEqual(missingOutputs.outcome, {
      state: "error",
      code: "dispatch",
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("App gate accepts only a published needs-change verdict without changing legacy approval semantics", async (t) => {
  const directory = await mkdtemp(path.join(process.cwd(), ".app-gate-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const artifact = path.join(directory, "review-result.json");
  await writeFile(artifact, '{"verdict":"needs-change"}');
  const environment = {
    AI_REVIEW_PREPARE_RESULT: "success",
    AI_REVIEW_AGENT_RESULT: "success",
    AI_REVIEW_SAFE_OUTPUTS_RESULT: "success",
    AI_REVIEW_VERDICT_RESULT: "success",
    AI_REVIEW_PUBLICATION_STATUS: "success",
    AI_REVIEW_PUBLICATION_ITEMS_APPLIED: "1",
  };
  const command = new URL("scripts/review-gate.ts", root).pathname;
  const run = (args: string[], env = environment) =>
    spawnSync(process.execPath, [command, ...args, artifact], {
      env,
      encoding: "utf8",
    });

  assert.equal(run(["--allow-needs-change"]).status, 0);
  assert.equal(run([]).status, 1);
  assert.equal(
    run(["--allow-needs-change"], {
      ...environment,
      AI_REVIEW_PUBLICATION_STATUS: "skipped",
    }).status,
    1,
  );
});

test("ordinary App and Worker Actions use version tags while compiler-owned engine locks remain pinned", async () => {
  const expected: Record<string, string> = {
    "actions/checkout": "v7.0.1",
    "actions/setup-node": "v7.2.0",
    "pnpm/action-setup": "v6.1.1",
    "actions/create-github-app-token": "v3.5.0",
  };
  for (const file of ["app-review.yml", "deploy-worker.yml"]) {
    const workflow = await readWorkflow(file);
    const jobs = workflow.getIn(["jobs"]);
    assert.ok(isMap(jobs));
    for (const job of jobs.items) {
      assert.ok(isMap(job.value));
      const steps = job.value.get("steps");
      if (!isSeq(steps)) continue;
      for (const entry of steps.items) {
        if (!isMap(entry)) continue;
        const action = entry.get("uses");
        if (typeof action !== "string") continue;
        const [name, version] = action.split("@");
        if (file === "deploy-worker.yml" && name && name in expected)
          assert.equal(version, expected[name]);
        if (name === "actions/create-github-app-token")
          assert.equal(version, "v3.5.0");
        if (
          name === "actions/checkout" ||
          name === "actions/setup-node" ||
          name === "pnpm/action-setup" ||
          name === "actions/create-github-app-token"
        )
          assert.ok(version && /^v[0-9]/u.test(version));
      }
    }
  }
  for (const backend of engines) {
    const lock = await readWorkflow(`app-review-${backend}.lock.yml`);
    const steps = lock.getIn(["jobs", "agent", "steps"]);
    assert.ok(isSeq(steps));
    assert.ok(
      steps.items.some(
        (entry) =>
          isMap(entry) &&
          typeof entry.get("uses") === "string" &&
          /actions\/checkout@[0-9a-f]{40}/u.test(String(entry.get("uses"))),
      ),
    );
  }
});
