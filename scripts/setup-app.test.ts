import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../", import.meta.url);

async function read(file: string): Promise<string> {
  return readFile(new URL(file, root), "utf8");
}

test("App wizard maps hidden secrets and public variables to their owning surfaces", async () => {
  const wizard = await read("scripts/setup-app.sh");
  const worker = await read("worker/src/index.ts");
  const github = await read("worker/src/github.ts");
  const outer = await read(".github/workflows/app-review.yml");
  const core = await read(".github/workflows/shared/app-review-core.md");
  const deploy = await read(".github/workflows/deploy-worker.yml");

  for (const name of [
    "CLOUDFLARE_ACCOUNT_ID",
    "CLOUDFLARE_API_TOKEN",
    "GITHUB_APP_PRIVATE_KEY",
    "GITHUB_WEBHOOK_SECRET",
    "DEEPSEEK_API_KEY",
    "TAVILY_API_KEY",
  ]) {
    assert.match(wizard, new RegExp(`\\bask_secret ${name} `, "u"));
  }
  for (const name of [
    "CLOUDFLARE_ACCOUNT_ID",
    "CLOUDFLARE_API_TOKEN",
    "DEEPSEEK_API_KEY",
    "TAVILY_API_KEY",
  ]) {
    assert.match(wizard, new RegExp(`\\bset_secret ${name} `, "u"));
    assert.match(deploy + outer, new RegExp(`secrets\\.${name}\\b`, "u"));
  }
  assert.match(wizard, /\bset_secret AI_REVIEW_APP_PRIVATE_KEY /u);
  assert.match(outer + core, /secrets\.AI_REVIEW_APP_PRIVATE_KEY\b/u);
  for (const name of ["AI_REVIEW_APP_CLIENT_ID", "AI_REVIEW_APP_SLUG"]) {
    assert.match(wizard, new RegExp(`\\bset_var ${name} `, "u"));
    assert.match(outer + core, new RegExp(`vars\\.${name}\\b`, "u"));
  }
  for (const name of [
    "GITHUB_APP_ID",
    "GITHUB_APP_PRIVATE_KEY",
    "GITHUB_WEBHOOK_SECRET",
    "AI_REVIEW_APP_SLUG",
  ]) {
    assert.match(worker, new RegExp(`\\b${name}: string`, "u"));
    assert.match(wizard, new RegExp(`\\b${name}\\b`, "u"));
  }
  assert.match(wizard, /\bcloudflare_secret GITHUB_APP_PRIVATE_KEY /u);
  assert.match(wizard, /\bcloudflare_secret GITHUB_WEBHOOK_SECRET /u);
  assert.match(wizard, /GITHUB_APP_ID.*text variable/u);
  assert.match(wizard, /AI_REVIEW_APP_SLUG.*text variable/u);
  assert.match(wizard, /GH_REPO=Soulike\/ai-review-workflow/u);
  assert.match(github, /const CENTRAL_OWNER = "Soulike"/u);
  assert.match(github, /const CENTRAL_REPOSITORY = "ai-review-workflow"/u);
  assert.match(github, /const CENTRAL_WORKFLOW = "app-review.yml"/u);
  assert.match(github, /const CENTRAL_REF = "main"/u);
});

test("App wizard orders installations and preserves dashboard variables across deployment", async () => {
  const wizard = await read("scripts/setup-app.sh");
  const config = await read("worker/wrangler.jsonc");
  const stages = [...wizard.matchAll(/^stage "([^"]+)"/gmu)].map(
    (stage) => stage[1] ?? "",
  );
  assert.equal(
    stages.length,
    Number([...wizard.matchAll(/^TOTAL_STAGES=(\d+)$/gmu)].at(-1)?.[1]),
  );
  assert.deepEqual(
    stages.map((stage) => stage.split(":")[0]),
    [
      "Prerequisites",
      "Cloudflare account",
      "Cloudflare API token",
      "Initial Worker deployment",
      "Webhook secret",
      "Register the GitHub App",
      "App private key",
      "Central installation",
      "Pilot installation",
      "Cloudflare bindings",
      "Search credentials",
      "Verify",
    ],
  );
  assert.match(wizard, /Actions.*Read & write/u);
  assert.match(wizard, /Contents.*Read-only/u);
  assert.match(wizard, /contents: write.*never/u);
  assert.match(wizard, /Check run.*Issue comment.*Pull request/u);
  assert.match(wizard, /central.*actions: write.*consumer.*checks: write/u);
  assert.match(wizard, /consumer.*no Actions: write or Contents: write/u);
  assert.match(config, /"keep_vars"\s*:\s*true/u);
});
