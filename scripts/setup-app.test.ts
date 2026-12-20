import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
  askConfirm,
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
  const wranglerPkgDir = join(directory, "worker", "node_modules", "wrangler");
  await mkdir(wranglerPkgDir, { recursive: true });
  await writeFile(
    join(directory, "worker", "package.json"),
    JSON.stringify({ name: "worker" }),
  );
  await writeFile(
    join(wranglerPkgDir, "package.json"),
    JSON.stringify({
      name: "wrangler",
      exports: { "./package.json": "./package.json" },
      bin: { wrangler: "./dist/custom-wrangler.js" },
    }),
  );
  const state = await createStateStore(join(cacheDir, "state.json"));
  const calls: Array<{
    command: string;
    args: string[];
    input: string | undefined;
    env: NodeJS.ProcessEnv | undefined;
    cwd: string | undefined;
  }> = [];
  const messages: string[] = [];
  const steps: string[] = [];
  const events: string[] = [];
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
    step: (message) => {
      steps.push(message);
    },
    stage: (_index, _total, title) => {
      stages.push(title);
    },
    open: async (url) => {
      urls.push(url);
      events.push(`open:${url}`);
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
      events.push(`run:${command}:${args.slice(1).join(" ")}`);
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
    events,
    messages,
    prompts,
    stages,
    steps,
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
  const {
    directory,
    host,
    state,
    calls,
    events,
    messages,
    prompts,
    stages,
    steps,
    urls,
  } = await fixture(t);
  const result = await runSetupWizard(host, state, { root: directory });

  assert.deepEqual(stages, [
    "Prerequisites: owner and public pilot",
    "Cloudflare account: Workers Free",
    "Cloudflare API token: central GitHub secrets",
    "Initial Worker deployment: get the public URL",
    "Webhook secret: generate a shared HMAC value",
    "Register the GitHub App: permissions and subscriptions",
    "App private key: capture and store centrally",
    "Cloudflare bindings: public variables and private secrets",
    "Central installation: dispatch repository",
    "Pilot installation: public consumer",
    "Search credentials: central GitHub Actions secrets",
    "Verify: webhook delivery and pilot review gate",
  ]);
  const secretBulkEvent = events.indexOf(`run:${process.execPath}:secret bulk`);
  const installEvent = events.indexOf(
    "open:https://github.com/apps/ai-review/installations/new",
  );
  assert.ok(secretBulkEvent >= 0 && secretBulkEvent < installEvent);
  const permissionsText = steps.join("\n");
  for (const label of [
    "Code scanning alerts",
    "Commit statuses",
    "Dependabot alerts",
  ]) {
    assert.ok(permissionsText.includes(label), `Missing UI label: ${label}`);
  }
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
    await realpath(directory),
    "worker",
    "node_modules",
    "wrangler",
    "dist",
    "custom-wrangler.js",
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

test("wizard hardens state file permissions and warns when state path is outside .cache", async (t) => {
  const { directory, host } = await fixture(t);
  const file = join(directory, "custom-state.json");
  await writeFile(file, JSON.stringify({ PILOT_REPOSITORY: "Soulike/pilot" }));
  await chmod(file, 0o644);
  const state = await createStateStore(file);
  await state.set("GITHUB_WEBHOOK_SECRET", "webhook-secret");
  if (process.platform !== "win32") {
    assert.equal((await stat(file)).mode & 0o777, 0o600);
  }
  const messages: string[] = [];
  await runSetupWizard(
    {
      ...host,
      say: (message) => {
        messages.push(message);
      },
    },
    state,
    { root: directory },
  );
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

test("prompt seam keeps TTY secrets hidden when stdout is piped and rejects EOF or stream errors with raw-mode cleanup", async () => {
  const options = {
    key: "VALUE",
    prompt: "Secret:",
    secret: true,
    current: undefined,
    suggestion: undefined,
  };
  const makeTty = () => {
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
    return { input, output, rawModes };
  };

  // Successive text -> confirm -> secret prompts keep working on the same TTY
  // stream (input.resume() restarts reading after the prior prompt's pause())
  // while keeping secret input hidden even when stdout is redirected.
  const tty = makeTty();
  let displayed = "";
  tty.output.setEncoding("utf8").on("data", (chunk: string) => {
    displayed += chunk;
  });
  const firstPrompt = askPrompt(tty.input, tty.output, {
    ...options,
    prompt: "Pilot:",
    secret: false,
  });
  tty.input.write("Soulike/pilot\r");
  assert.equal(await firstPrompt, "Soulike/pilot");

  const confirmPrompt = askConfirm(tty.input, tty.output, "Continue?");
  tty.input.write("y\r");
  assert.equal(await confirmPrompt, true);

  const secretPrompt = askPrompt(tty.input, tty.output, options);
  tty.input.write("private-value\r");
  assert.equal(await secretPrompt, "private-value");
  assert.doesNotMatch(displayed, /private-value/u);
  assert.equal(tty.rawModes.at(-1), false);

  // Between-prompt EOF on an already-ended TTY stream rejects immediately.
  const ended = new Promise<void>((resolve) => tty.input.once("end", resolve));
  tty.input.end();
  tty.input.resume();
  await ended;
  await assert.rejects(askPrompt(tty.input, tty.output, options), /EOF/iu);

  // Stream error aborts cleanly and restores raw mode without crashing.
  const errCase = makeTty();
  const errPending = askPrompt(errCase.input, errCase.output, options);
  errCase.input.emit("error", new Error("tty read failure"));
  await assert.rejects(errPending, /tty read failure/u);
  assert.equal(errCase.rawModes.at(-1), false);
});

test("wizard CLI fails closed on non-TTY stdin without launching a browser", async (t) => {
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
  assert.match(result.stderr, /TTY|EOF/iu);
  assert.doesNotMatch(result.stdout, /Opening /u);
  assert.match(result.stdout, /Open manually/u);
});
