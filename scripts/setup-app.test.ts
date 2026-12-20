import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
  askPrompt,
  createStateStore,
  runCommand,
  runSetupWizard,
  type WizardHost,
} from "./lib/setup-app.ts";

const root = new URL("../", import.meta.url);
const pem = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
}).privateKey;

async function read(file: string): Promise<string> {
  return readFile(new URL(file, root), "utf8");
}

async function fixture(t: test.TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "ai-review-setup-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cacheDir = join(directory, ".cache", "ai-review-provisioning");
  await mkdir(cacheDir, { recursive: true });
  const state = await createStateStore(join(cacheDir, "state.json"));
  const calls: Array<{
    command: string;
    args: string[];
    input: string | undefined;
    env: NodeJS.ProcessEnv | undefined;
    cwd: string | undefined;
  }> = [];
  const messages: string[] = [];
  const prompts: Array<{
    key: string;
    secret: boolean;
    current: string | undefined;
  }> = [];
  const stages: string[] = [];
  const urls: string[] = [];
  const answers: Record<string, string> = {
    PILOT_REPOSITORY: "Soulike/pilot",
    CLOUDFLARE_ACCOUNT_ID: "account-id",
    CLOUDFLARE_API_TOKEN: "cloudflare-token",
    WORKER_URL: "https://ai-review-webhook.example.workers.dev",
    GITHUB_WEBHOOK_SECRET: "webhook-secret",
    GITHUB_APP_ID: "12345",
    AI_REVIEW_APP_SLUG: "ai-review",
    AI_REVIEW_APP_CLIENT_ID: "Iv-client",
    GITHUB_APP_PRIVATE_KEY: pem.replaceAll("\n", "\\n"),
    DEEPSEEK_API_KEY: "deepseek-key",
  };
  const host: WizardHost = {
    say: (message) => {
      messages.push(message);
    },
    step: () => {},
    stage: (_index, _total, title) => {
      stages.push(title);
    },
    open: async (url) => {
      urls.push(url);
    },
    ask: async ({ key, secret, current }) => {
      prompts.push({ key, secret, current });
      return answers[key] ?? "";
    },
    confirm: async () => true,
    readFile: async () => pem,
    run: async (command, args, options) => {
      calls.push({
        command,
        args,
        input: options?.input,
        env: options?.env,
        cwd: options?.cwd,
      });
      if (command === "cf" && args[0] === "auth") {
        return {
          stdout: JSON.stringify({
            authenticated: true,
            accounts: [{ id: "account-id", name: "Example" }],
          }),
          stderr: "",
        };
      }
      return { stdout: "", stderr: "" };
    },
  };
  return {
    directory,
    state,
    host,
    calls,
    messages,
    prompts,
    stages,
    urls,
    answers,
  };
}

test("App wizard maps hidden secrets and public variables to their owning surfaces", async () => {
  const worker = await read("worker/src/index.ts");
  const github = await read("worker/src/github.ts");
  const outer = await read(".github/workflows/app-review.yml");
  const core = await read(".github/workflows/shared/app-review-core.md");
  const deploy = await read(".github/workflows/deploy-worker.yml");
  const wizard = await read("scripts/lib/setup-app.ts");

  for (const name of [
    "CLOUDFLARE_ACCOUNT_ID",
    "CLOUDFLARE_API_TOKEN",
    "DEEPSEEK_API_KEY",
    "TAVILY_API_KEY",
  ]) {
    assert.match(wizard, new RegExp(`\\b${name}\\b`, "u"));
    assert.match(deploy + outer, new RegExp(`secrets\\.${name}\\b`, "u"));
  }
  assert.match(wizard, /\bAI_REVIEW_APP_PRIVATE_KEY\b/u);
  assert.match(outer + core, /secrets\.AI_REVIEW_APP_PRIVATE_KEY\b/u);
  for (const name of ["AI_REVIEW_APP_CLIENT_ID", "AI_REVIEW_APP_SLUG"]) {
    assert.match(wizard, new RegExp(`\\b${name}\\b`, "u"));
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
  assert.match(github, /const CENTRAL_OWNER = "Soulike"/u);
  assert.match(github, /const CENTRAL_REPOSITORY = "ai-review-workflow"/u);
  assert.match(github, /const CENTRAL_WORKFLOW = "app-review.yml"/u);
  assert.match(github, /const CENTRAL_REF = "main"/u);
});

test("wizard runs ordered stages and invokes pinned Wrangler directly through Node", async (t) => {
  const { directory, host, state, calls, messages, prompts, stages, urls } =
    await fixture(t);
  const result = await runSetupWizard(host, state, { root: directory });

  assert.deepEqual(stages, [
    "Prerequisites: owner and public pilot",
    "Cloudflare account: Workers Free",
    "Cloudflare API token: central GitHub secrets",
    "Initial Worker deployment: get the public URL",
    "Webhook secret: generate a shared HMAC value",
    "Register the GitHub App: permissions and subscriptions",
    "App private key: capture and store centrally",
    "Central installation: dispatch repository",
    "Pilot installation: public consumer",
    "Cloudflare bindings: public variables and private secrets",
    "Search credentials: central GitHub Actions secrets",
    "Verify: webhook delivery and pilot review gate",
  ]);
  assert.deepEqual(result.skipped, []);
  assert.ok(
    messages.some((message) => message.includes("(git-ignored, private)")),
  );
  assert.ok(urls.some((url) => url === "https://github.com/settings/apps/new"));
  assert.ok(urls.some((url) => url === "https://github.com/Soulike/pilot"));
  assert.deepEqual(
    prompts.filter(({ secret }) => secret).map(({ key }) => key),
    [
      "CLOUDFLARE_ACCOUNT_ID",
      "CLOUDFLARE_API_TOKEN",
      "GITHUB_WEBHOOK_SECRET",
      "GITHUB_APP_PRIVATE_KEY",
      "DEEPSEEK_API_KEY",
      "TAVILY_API_KEY",
    ],
  );
  assert.deepEqual(
    calls.find(({ command }) => command === "cf"),
    {
      command: "cf",
      args: ["auth", "whoami", "--json"],
      input: undefined,
      env: undefined,
      cwd: undefined,
    },
  );
  const wranglerBin = join(
    directory,
    "worker",
    "node_modules",
    "wrangler",
    "bin",
    "wrangler.js",
  );
  const wrangler = calls.filter(({ command }) => command === process.execPath);
  assert.deepEqual(
    wrangler.map(({ args }) => args),
    [
      [wranglerBin, "deploy"],
      [
        wranglerBin,
        "deploy",
        "--keep-vars",
        "--var",
        "GITHUB_APP_ID:12345",
        "--var",
        "AI_REVIEW_APP_SLUG:ai-review",
      ],
      [wranglerBin, "secret", "bulk"],
    ],
  );
  assert.deepEqual(JSON.parse(wrangler[2]?.input ?? "{}"), {
    GITHUB_APP_PRIVATE_KEY: pem.trimEnd(),
    GITHUB_WEBHOOK_SECRET: "webhook-secret",
  });
  for (const call of wrangler) {
    assert.equal(call.cwd, join(directory, "worker"));
    assert.equal(call.env?.CLOUDFLARE_ACCOUNT_ID, "account-id");
    assert.equal(call.env?.CLOUDFLARE_API_TOKEN, "cloudflare-token");
  }
  assert.ok(
    calls.every(
      ({ args }) => !args.some((arg) => arg.includes("webhook-secret")),
    ),
  );
  assert.ok(
    calls.some(
      ({ command, args, input }) =>
        command === "gh" &&
        args.includes("AI_REVIEW_APP_PRIVATE_KEY") &&
        input === pem.trimEnd(),
    ),
  );
});

test("wizard hardens JSON state permissions and warns when state path is outside .cache", async (t) => {
  const { directory, host } = await fixture(t);
  const file = join(directory, "values.json");
  await writeFile(
    file,
    JSON.stringify({ PILOT_REPOSITORY: "Soulike/pilot", VALUE: "a'b" }),
  );
  await chmod(file, 0o644);
  const state = await createStateStore(file);
  assert.equal(state.get("VALUE"), "a'b");
  assert.equal(state.get("PILOT_REPOSITORY"), "Soulike/pilot");
  await state.set("GITHUB_WEBHOOK_SECRET", "secret'with quote");
  assert.equal(
    (await createStateStore(file)).get("GITHUB_WEBHOOK_SECRET"),
    "secret'with quote",
  );
  if (process.platform !== "win32") {
    assert.equal((await stat(file)).mode & 0o777, 0o600);
  }
  const messages: string[] = [];
  const warningHost: WizardHost = {
    ...host,
    say: (message) => {
      messages.push(message);
    },
  };
  await runSetupWizard(warningHost, state, { root: directory });
  assert.ok(
    messages.some((message) =>
      message.includes("not guaranteed to be git-ignored"),
    ),
  );
  assert.equal(
    messages.some((message) => message.includes("(git-ignored, private)")),
    false,
  );
});

test("wizard fails closed for invalid pilot, PEM, or missing search credentials", async (t) => {
  const invalidPilot = await fixture(t);
  invalidPilot.answers.PILOT_REPOSITORY = "Soulike/ai-review-workflow";
  await assert.rejects(
    runSetupWizard(invalidPilot.host, invalidPilot.state),
    /distinct/i,
  );
  assert.equal(invalidPilot.calls.length, 0);

  const invalidPem = await fixture(t);
  invalidPem.answers.GITHUB_APP_PRIVATE_KEY = "not-a-pem";
  await assert.rejects(
    runSetupWizard(invalidPem.host, invalidPem.state),
    /PEM/i,
  );
  assert.equal(
    invalidPem.calls.some(
      ({ command, args }) => command === "pnpm" && args.includes("secret"),
    ),
    false,
  );

  const noSearch = await fixture(t);
  noSearch.answers.DEEPSEEK_API_KEY = "";
  noSearch.answers.TAVILY_API_KEY = "";
  await assert.rejects(
    runSetupWizard(noSearch.host, noSearch.state),
    /search credential/i,
  );
});

test("wizard continues with manual account selection when cf is unavailable", async (t) => {
  const { host, state, calls, answers } = await fixture(t);
  const original = host.run;
  host.run = async (command, args, options) => {
    if (command === "cf") {
      throw Object.assign(new Error("not installed"), { code: "ENOENT" });
    }
    return original(command, args, options);
  };
  answers.CLOUDFLARE_ACCOUNT_ID = "manual-account";
  const result = await runSetupWizard(host, state);
  assert.deepEqual(result.skipped, []);
  assert.equal(state.get("CLOUDFLARE_ACCOUNT_ID"), "manual-account");
  assert.ok(calls.some(({ command }) => command === process.execPath));
});

test("wizard reports failed optional writes without claiming completion", async (t) => {
  const { host, state } = await fixture(t);
  const original = host.run;
  host.run = async (command, args, options) => {
    if (args.includes("bulk")) throw new Error("Cloudflare denied the request");
    return original(command, args, options);
  };
  const result = await runSetupWizard(host, state);
  assert.ok(
    result.skipped.some((item) => item.includes("Cloudflare Worker secrets")),
  );
});

test("wizard entrypoint exposes help without interactive provisioning", () => {
  const result = spawnSync(
    process.execPath,
    ["scripts/setup-app.ts", "--help"],
    {
      cwd: new URL("../", import.meta.url),
      encoding: "utf8",
    },
  );
  assert.equal(result.status, 0);
  assert.match(result.stdout, /pnpm setup:app/u);
  assert.match(result.stdout, /Wrangler/u);
});

test("wizard command boundary passes secrets through stdin without shell expansion", async () => {
  const result = await runCommand(
    process.execPath,
    [
      "-e",
      'let value=""; process.stdin.setEncoding("utf8"); process.stdin.on("data", chunk => value += chunk); process.stdin.on("end", () => process.stdout.write(JSON.stringify({args: process.argv.slice(1), value})));',
      "argument with spaces",
    ],
    { capture: true, input: "private\nvalue $HOME" },
  );
  assert.deepEqual(JSON.parse(result.stdout), {
    args: ["argument with spaces"],
    value: "private\nvalue $HOME",
  });
  await assert.rejects(
    runCommand(process.execPath, ["-e", "process.exit(7)"], { capture: true }),
    /exited 7/u,
  );
});

test("TTY secret input enables raw mode and stays hidden even when stdout is redirected", async () => {
  const rawModes: boolean[] = [];
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: (mode: boolean) => {
      rawModes.push(mode);
    },
  });
  const output = Object.assign(new PassThrough(), {
    isTTY: false,
    columns: 80,
  });
  let displayed = "";
  output.setEncoding("utf8").on("data", (chunk: string) => {
    displayed += chunk;
  });
  const pending = askPrompt(input, output, {
    key: "VALUE",
    prompt: "Secret:",
    secret: true,
    current: undefined,
    suggestion: undefined,
  });
  input.write("private-value\r");
  assert.equal(await pending, "private-value");
  assert.doesNotMatch(displayed, /private-value/u);
  assert.ok(rawModes.includes(true));
  assert.equal(rawModes.at(-1), false);
});

test("input stream errors reject pending prompts and restore raw mode", async () => {
  const rawModes: boolean[] = [];
  const ttyInput = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: (mode: boolean) => {
      rawModes.push(mode);
    },
  });
  const ttyOutput = Object.assign(new PassThrough(), { columns: 80 });
  const ttyPending = askPrompt(ttyInput, ttyOutput, {
    key: "VALUE",
    prompt: "Secret:",
    secret: true,
    current: undefined,
    suggestion: undefined,
  });
  ttyInput.emit("error", new Error("tty read failure"));
  await assert.rejects(ttyPending, /tty read failure/u);
  assert.equal(rawModes.at(-1), false);

  const pipedInput = new PassThrough();
  const pipedOutput = new PassThrough();
  const pipedPending = askPrompt(pipedInput, pipedOutput, {
    key: "VALUE",
    prompt: "Value:",
    secret: false,
    current: undefined,
    suggestion: undefined,
  });
  pipedInput.emit("error", new Error("pipe read failure"));
  await assert.rejects(pipedPending, /pipe read failure/u);
});

test("unanswered input EOF and between-prompt EOF reject instead of leaving the wizard pending", async () => {
  const options = {
    key: "VALUE",
    prompt: "Value:",
    secret: false,
    current: undefined,
    suggestion: undefined,
  };

  const immediateInput = new PassThrough();
  const immediatePending = askPrompt(
    immediateInput,
    new PassThrough(),
    options,
  );
  immediateInput.end();
  await assert.rejects(immediatePending, /input ended|end of input|EOF/iu);

  const sequentialInput = new PassThrough();
  const sequentialOutput = new PassThrough();
  const first = askPrompt(sequentialInput, sequentialOutput, options);
  sequentialInput.write("first\n");
  assert.equal(await first, "first");

  const ended = new Promise<void>((resolve) =>
    sequentialInput.once("end", resolve),
  );
  sequentialInput.end();
  sequentialInput.resume();
  await ended;
  assert.equal(sequentialInput.readableEnded, true);

  await assert.rejects(
    askPrompt(sequentialInput, sequentialOutput, options),
    /input ended|end of input|EOF/iu,
  );
});

test("wizard CLI exits unsuccessfully when stdin ends before an answer", async (t) => {
  const { directory } = await fixture(t);
  const result = spawnSync(process.execPath, ["scripts/setup-app.ts"], {
    cwd: new URL("../", import.meta.url),
    env: {
      ...process.env,
      ENV_FILE: join(directory, "cli.json"),
    },
    input: "",
    encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /input ended|end of input|EOF/iu);
  assert.doesNotMatch(result.stdout, /Opening /u);
  assert.match(result.stdout, /Open manually/u);
});

test(
  "wizard CLI exits unsuccessfully when stdin ends between prompts",
  { timeout: 10_000 },
  async (t) => {
    const { directory } = await fixture(t);
    const child = spawn(process.execPath, ["scripts/setup-app.ts"], {
      cwd: new URL("../", import.meta.url),
      env: {
        ...process.env,
        PATH: `${directory}${process.platform === "win32" ? ";" : ":"}${dirname(process.execPath)}`,
        ENV_FILE: join(directory, "cli.json"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const closed = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    t.after(async () => {
      if (
        child.exitCode === null &&
        child.signalCode === null &&
        child.kill()
      ) {
        await closed;
      }
    });
    let stdout = "";
    let stderr = "";
    let sentPilot = false;
    let confirmed = false;
    let closedInput = false;
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
      if (
        !sentPilot &&
        stdout.includes(
          "Public pilot consumer (owner/repository; distinct from central): ",
        )
      ) {
        sentPilot = true;
        child.stdin.write("Soulike/pilot\n");
      } else if (
        !confirmed &&
        stdout.includes(
          "Is Soulike/pilot public and owned by Soulike, with permission to install the App? [y/N] ",
        )
      ) {
        confirmed = true;
        child.stdin.write("y\n");
      } else if (
        confirmed &&
        !closedInput &&
        stdout.includes("Cloudflare account: Workers Free")
      ) {
        closedInput = true;
        child.stdin.end();
      }
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    assert.equal(await closed, 1);
    assert.equal(closedInput, true);
    assert.match(stdout, /Is Soulike\/pilot public/u);
    assert.match(stdout, /Cloudflare Account ID/u);
    assert.match(stderr, /input ended|end of input|EOF/iu);
    assert.doesNotMatch(stdout, /Opening /u);
    assert.match(stdout, /Open manually/u);
  },
);
