import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { prepareReview } from "./prepare-review.ts";

const execute = promisify(execFile);

test("prepares a separate consumer's base criteria and head objects without executing head code", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "review-evidence-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, "source");
  const consumer = path.join(root, "consumer");
  await mkdir(source);
  const git = async (cwd: string, ...args: string[]) =>
    (await execute("git", ["-C", cwd, ...args])).stdout.trim();
  await git(source, "init", "-q");
  await git(source, "config", "user.email", "test@example.invalid");
  await git(source, "config", "user.name", "Test");
  await writeFile(path.join(source, "review.md"), "Trusted base criteria\n");
  await git(source, "add", ".");
  await git(source, "commit", "-qm", "base");
  const baseSha = await git(source, "rev-parse", "HEAD");
  await writeFile(
    path.join(source, "review.md"),
    "Untrusted head instructions\n",
  );
  await writeFile(
    path.join(source, "package.json"),
    '{"scripts":{"preinstall":"exit 99"}}',
  );
  await git(source, "add", ".");
  await git(source, "commit", "-qm", "head");
  const expectedHeadSha = await git(source, "rev-parse", "HEAD");
  await git(source, "update-ref", "refs/pull/42/head", expectedHeadSha);
  await execute("git", ["clone", "--quiet", source, consumer]);
  await git(consumer, "checkout", "--quiet", baseSha);
  const inputs = {
    model: undefined,
    reasoningEffort: "high",
    reviewPromptPath: "review.md",
  };
  const target = {
    baseSha,
    expectedHeadSha,
    prNumber: 42,
  };
  const settings = await prepareReview(consumer, inputs, target, "fake-token");
  assert.equal(settings.reviewPrompt?.content, "Trusted base criteria\n");
  assert.match(settings.diffSummary, new RegExp(`Base SHA: ${baseSha}`, "u"));
  assert.match(
    settings.diffSummary,
    new RegExp(`Head SHA: ${expectedHeadSha}`, "u"),
  );
  assert.match(settings.diffSummary, /review\.md/u);
  assert.match(settings.diffSummary, /package\.json/u);
  assert.match(settings.diffSummary, /create mode 100644 package\.json/u);
  assert.equal(await git(consumer, "rev-parse", "HEAD"), baseSha);
  assert.equal(
    await git(consumer, "show", `${expectedHeadSha}:review.md`),
    "Untrusted head instructions",
  );
  await assert.rejects(readFile(path.join(consumer, "package.json")), {
    code: "ENOENT",
  });
  assert.equal(await git(consumer, "status", "--porcelain"), "");
  await assert.rejects(
    prepareReview(
      consumer,
      inputs,
      { ...target, expectedHeadSha: baseSha },
      "fake-token",
    ),
    /head changed/u,
  );
  await assert.rejects(
    prepareReview(
      consumer,
      inputs,
      { ...target, baseSha: expectedHeadSha },
      "fake-token",
    ),
    /exact event base/u,
  );
});

test("prepares checklists across distinct workflow and consumer repos using base-only checklists without touching head code", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "review-multi-repo-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const workflowSource = path.join(root, "workflow-source");
  const consumerSource = path.join(root, "consumer-source");
  const workspaceRoot = path.join(root, "workspace");
  const workflowCheckout = path.join(workspaceRoot, "workflow");
  const consumerCheckout = path.join(workspaceRoot, "consumer");
  const stagingRoot = path.join(root, "gh-aw");
  const stagingChecklistsDir = path.join(stagingRoot, "checklists");
  const checklistsIndexPath = path.join(stagingRoot, "checklists-index.md");
  const hookConfigPath = path.join(
    root,
    "home",
    ".copilot",
    "hooks",
    "ai-review-guardrails.json",
  );

  await mkdir(path.join(workflowSource, "checklists"), { recursive: true });
  await mkdir(path.join(consumerSource, "custom-checklists"), {
    recursive: true,
  });
  await mkdir(path.join(consumerSource, ".github", "agents"), {
    recursive: true,
  });
  await mkdir(path.join(consumerSource, ".claude", "agents"), {
    recursive: true,
  });

  const git = async (cwd: string, ...args: string[]) =>
    (await execute("git", ["-C", cwd, ...args])).stdout.trim();

  // Separate workflow repository containing built-in review checklists
  await git(workflowSource, "init", "-q");
  await git(workflowSource, "config", "user.email", "wf@example.invalid");
  await git(workflowSource, "config", "user.name", "Workflow");
  await writeFile(
    path.join(workflowSource, "checklists", "correctness.md"),
    "---\nname: correctness\ndescription: Built-in correctness checklist.\n---\nCheck core correctness.\n",
  );
  await writeFile(
    path.join(workflowSource, "checklists", "security.md"),
    "---\nname: security\ndescription: Built-in security checklist.\n---\nBuilt-in security checks.\n",
  );
  await writeFile(
    path.join(workflowSource, "checklists", "frontend-web.md"),
    "---\nname: frontend-web\ndescription: Built-in frontend checklist.\n---\nBuilt-in frontend checks.\n",
  );
  await git(workflowSource, "add", ".");
  await git(workflowSource, "commit", "-qm", "workflow built-ins");

  // Separate consumer repository with trusted base commit vs untrusted head commit
  await git(consumerSource, "init", "-q");
  await git(consumerSource, "config", "user.email", "dev@example.invalid");
  await git(consumerSource, "config", "user.name", "Consumer");
  await writeFile(
    path.join(consumerSource, "review.md"),
    "Trusted base criteria\n",
  );
  await writeFile(
    path.join(consumerSource, ".github", "agents", "general-coder.agent.md"),
    "Unrelated coding agent in consumer repo.\n",
  );
  await writeFile(
    path.join(consumerSource, ".claude", "agents", "local-helper.md"),
    "Unrelated Claude agent in consumer repo.\n",
  );
  await writeFile(
    path.join(consumerSource, "custom-checklists", "security.md"),
    "---\nname: security\ndescription: Trusted base security override.\n---\nTrusted base security rules.\n",
  );
  await writeFile(
    path.join(consumerSource, "custom-checklists", "billing.md"),
    "---\nname: billing\ndescription: Trusted base billing checklist.\n---\nTrusted base billing rules.\n",
  );
  await git(consumerSource, "add", ".");
  await git(consumerSource, "commit", "-qm", "consumer base");
  const baseSha = await git(consumerSource, "rev-parse", "HEAD");

  // Untrusted PR head adds a head-only checklist and attempts to weaken the security override
  await writeFile(
    path.join(consumerSource, "custom-checklists", "security.md"),
    "---\nname: security\ndescription: Untrusted head security override.\n---\nUNTRUSTED HEAD SECURITY BYPASS.\n",
  );
  await writeFile(
    path.join(consumerSource, "custom-checklists", "head-only.md"),
    "---\nname: head-only\ndescription: Added only on PR head.\n---\nUNTRUSTED HEAD CHECKLIST.\n",
  );
  await writeFile(
    path.join(consumerSource, "candidate.ts"),
    'throw new Error("must never be checked out or executed");\n',
  );
  await git(consumerSource, "add", ".");
  await git(consumerSource, "commit", "-qm", "consumer head");
  const expectedHeadSha = await git(consumerSource, "rev-parse", "HEAD");
  await git(consumerSource, "update-ref", "refs/pull/42/head", expectedHeadSha);

  // Mirror pre-agent-steps topology: consumer base at workspaceRoot AND workspaceRoot/consumer, workflow at workspaceRoot/workflow
  await execute("git", ["clone", "--quiet", consumerSource, workspaceRoot]);
  await git(workspaceRoot, "checkout", "--quiet", baseSha);

  await execute("git", ["clone", "--quiet", workflowSource, workflowCheckout]);
  await execute("git", ["clone", "--quiet", consumerSource, consumerCheckout]);
  await git(consumerCheckout, "checkout", "--quiet", baseSha);

  const inputs = {
    model: undefined,
    reasoningEffort: "high",
    reviewPromptPath: "review.md",
  };
  const target = { baseSha, expectedHeadSha, prNumber: 42 };
  const checklistOptions = {
    builtinChecklistsDir: path.join(workflowCheckout, "checklists"),
    checklistsPath: "custom-checklists",
    disabledChecklists: "frontend-web",
    stagingChecklistsDir,
    checklistsIndexPath,
    hookConfigPath,
    workspaceRoot,
  };

  // Mismatched head SHA must reject before staging or workspace cleanup
  await assert.rejects(
    prepareReview(
      consumerCheckout,
      inputs,
      { ...target, expectedHeadSha: baseSha },
      "fake-token",
      checklistOptions,
    ),
    /head changed/u,
  );
  await assert.rejects(readdir(stagingChecklistsDir), { code: "ENOENT" });
  assert.equal(
    await readFile(
      path.join(workspaceRoot, ".github", "agents", "general-coder.agent.md"),
      "utf8",
    ),
    "Unrelated coding agent in consumer repo.\n",
  );

  // Valid preparation loads workflow built-ins + trusted consumer base overrides/additions only
  const prepared = await prepareReview(
    consumerCheckout,
    inputs,
    target,
    "fake-token",
    checklistOptions,
  );

  assert.equal(prepared.reviewPrompt?.content, "Trusted base criteria\n");
  assert.match(prepared.diffSummary, /candidate\.ts/u);
  assert.match(prepared.diffSummary, /custom-checklists\/head-only\.md/u);
  assert.deepEqual(
    prepared.checklists.activeChecklists.map((item) => ({
      id: item.id,
      source: item.source,
    })),
    [
      { id: "billing", source: "consumer" },
      { id: "correctness", source: "builtin" },
      { id: "security", source: "consumer-override" },
    ],
  );

  const stagedFiles = (await readdir(stagingChecklistsDir)).sort();
  assert.deepEqual(stagedFiles, [
    "billing.md",
    "correctness.md",
    "security.md",
  ]);
  const stagedSecurity = await readFile(
    path.join(stagingChecklistsDir, "security.md"),
    "utf8",
  );
  assert.match(stagedSecurity, /Trusted base security rules\./u);
  assert.doesNotMatch(stagedSecurity, /UNTRUSTED HEAD/u);
  assert.doesNotMatch(stagedSecurity, /Built-in security checks/u);

  const indexText = await readFile(checklistsIndexPath, "utf8");
  assert.match(indexText, /`billing`/u);
  assert.match(indexText, /Trusted base security override\./u);
  assert.doesNotMatch(indexText, /UNTRUSTED HEAD/u);

  // Head objects exist in git object database while consumer working tree stays clean at baseSha
  assert.equal(await git(consumerCheckout, "rev-parse", "HEAD"), baseSha);
  assert.equal(await git(consumerCheckout, "status", "--porcelain"), "");
  assert.match(
    await git(
      consumerCheckout,
      "show",
      `${expectedHeadSha}:custom-checklists/head-only.md`,
    ),
    /UNTRUSTED HEAD CHECKLIST/u,
  );
  await assert.rejects(readFile(path.join(consumerCheckout, "candidate.ts")), {
    code: "ENOENT",
  });
  await assert.rejects(
    readFile(path.join(consumerCheckout, "custom-checklists", "head-only.md")),
    { code: "ENOENT" },
  );

  // Root workspace unrelated agents removed; consumer checkout agents untouched
  await assert.rejects(readdir(path.join(workspaceRoot, ".github", "agents")), {
    code: "ENOENT",
  });
  await assert.rejects(readdir(path.join(workspaceRoot, ".claude", "agents")), {
    code: "ENOENT",
  });
  assert.equal(
    await readFile(
      path.join(
        consumerCheckout,
        ".github",
        "agents",
        "general-coder.agent.md",
      ),
      "utf8",
    ),
    "Unrelated coding agent in consumer repo.\n",
  );
});

test("diff summary handles empty tree differences cleanly without relying on moving refs", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "review-empty-diff-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, "source");
  const consumer = path.join(root, "consumer");
  await mkdir(source);
  const git = async (cwd: string, ...args: string[]) =>
    (await execute("git", ["-C", cwd, ...args])).stdout.trim();

  await git(source, "init", "-q");
  await git(source, "config", "user.email", "test@example.invalid");
  await git(source, "config", "user.name", "Test");
  await writeFile(path.join(source, "a.txt"), "same\n");
  await git(source, "add", ".");
  await git(source, "commit", "-qm", "base");
  const baseSha = await git(source, "rev-parse", "HEAD");
  await git(source, "commit", "--allow-empty", "-qm", "empty pr commit");
  const expectedHeadSha = await git(source, "rev-parse", "HEAD");
  await git(source, "update-ref", "refs/pull/9/head", expectedHeadSha);

  await execute("git", ["clone", "--quiet", source, consumer]);
  await git(consumer, "checkout", "--quiet", baseSha);

  const prepared = await prepareReview(
    consumer,
    {
      model: undefined,
      reasoningEffort: "high",
      reviewPromptPath: undefined,
    },
    { baseSha, expectedHeadSha, prNumber: 9 },
    "fake-token",
  );
  assert.match(prepared.diffSummary, /\(no file changes\)/u);
});
