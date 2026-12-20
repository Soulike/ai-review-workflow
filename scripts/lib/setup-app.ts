import { spawn } from "node:child_process";
import { createPrivateKey } from "node:crypto";
import { mkdir, open, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { PassThrough, Writable, type Readable } from "node:stream";
import {
  CANCEL_SYMBOL,
  confirm,
  isCancel,
  password,
  text,
} from "@clack/prompts";
import { isWithin } from "./review-settings.ts";

export const CENTRAL_REPOSITORY = "Soulike/ai-review-workflow";
export const WORKER_NAME = "ai-review-webhook";

export interface CommandOptions {
  input?: string;
  capture?: boolean;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

export interface CommandResult {
  stdout: string;
  stderr: string;
}

export interface WizardHost {
  say(message: string): void;
  step(message: string): void;
  stage(index: number, total: number, title: string): void;
  open(url: string): Promise<void>;
  ask(options: {
    key: string;
    prompt: string;
    secret: boolean;
    current: string | undefined;
    suggestion: string | undefined;
  }): Promise<string>;
  confirm(message: string): Promise<boolean>;
  readFile(path: string): Promise<string>;
  run(
    command: string,
    args: string[],
    options?: CommandOptions,
  ): Promise<CommandResult>;
}

export interface SetupState {
  path: string;
  get(key: string): string | undefined;
  set(key: string, value: string): Promise<void>;
}

export interface SetupResult {
  skipped: string[];
  written: string[];
}

export function runCommand(
  executable: string,
  args: string[],
  options: CommandOptions = {},
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: [
        options.input === undefined ? "inherit" : "pipe",
        options.capture ? "pipe" : "inherit",
        options.capture ? "pipe" : "inherit",
      ],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else
        reject(
          new Error(
            `${executable} exited ${code ?? "without a status"}${stderr ? `: ${stderr.trim()}` : ""}`,
          ),
        );
    });
    if (options.input !== undefined) {
      child.stdin?.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "EPIPE") reject(error);
      });
      child.stdin?.end(options.input);
    }
  });
}

export type TerminalInput = Readable & {
  isTTY?: boolean;
  setRawMode?: (mode: boolean) => unknown;
};

async function runClackPrompt<T extends string | boolean>(
  input: TerminalInput,
  output: Writable,
  run: (options: {
    input: Readable;
    output: Writable;
    signal: AbortSignal;
  }) => Promise<T | typeof CANCEL_SYMBOL>,
): Promise<T> {
  const eof = "Input ended before an answer was provided (EOF).";
  if (input.readableEnded || input.destroyed) {
    throw new Error(eof);
  }
  // Forward raw TTY bytes through a proxy so input stream errors abort cleanly
  // instead of becoming uncaught EventEmitter errors on Clack's internal readline.
  const proxy = Object.assign(new PassThrough(), {
    isTTY: Boolean(input.isTTY),
    setRawMode: (mode: boolean) => input.setRawMode?.(mode),
  });
  const controller = new AbortController();
  let streamFailure: Error | undefined;
  const onData = (chunk: Buffer | string) => {
    proxy.write(chunk);
  };
  const onEnd = () => {
    streamFailure ??= new Error(eof);
    controller.abort();
  };
  const onError = (error: unknown) => {
    streamFailure ??=
      error instanceof Error
        ? error
        : new Error(`Input error: ${String(error)}`);
    controller.abort();
  };
  input.on("data", onData);
  input.once("end", onEnd);
  input.once("close", onEnd);
  input.once("error", onError);
  try {
    const value = await run({
      input: proxy,
      output,
      signal: controller.signal,
    });
    if (streamFailure !== undefined) throw streamFailure;
    if (value === CANCEL_SYMBOL || isCancel(value)) {
      throw new Error("Setup cancelled before an answer was provided.");
    }
    return value;
  } finally {
    input.off("data", onData);
    input.off("end", onEnd);
    input.off("close", onEnd);
    input.off("error", onError);
    input.pause();
    proxy.end();
    if (input.isTTY) input.setRawMode?.(false);
  }
}

async function readLineNonInteractive(
  input: TerminalInput,
  output: Writable,
  message: string,
): Promise<string> {
  const eof = "Input ended before an answer was provided (EOF).";
  output.write(`${message} `);
  if (input.readableEnded || input.destroyed) {
    throw new Error(eof);
  }
  const reader = createInterface({ input, output, terminal: false });
  let settled = false;
  const terminated = new Promise<never>((_resolve, reject) => {
    reader.once("error", (error: unknown) => {
      if (!settled) {
        settled = true;
        reject(
          error instanceof Error
            ? error
            : new Error(`Input error: ${String(error)}`),
        );
      }
    });
    reader.once("close", () => {
      if (!settled) {
        settled = true;
        reject(new Error(eof));
      }
    });
  });
  try {
    const answer = await Promise.race([reader.question(""), terminated]);
    settled = true;
    return answer;
  } finally {
    settled = true;
    reader.close();
  }
}

export async function askPrompt(
  input: TerminalInput,
  output: Writable & { columns?: number; isTTY?: boolean },
  options: Parameters<WizardHost["ask"]>[0],
): Promise<string> {
  const suffix =
    options.current !== undefined && options.current !== ""
      ? " [Enter keeps current]"
      : options.suggestion !== undefined
        ? " [Enter uses detected account]"
        : "";
  const message = `${options.prompt}${suffix}`;
  if (input.isTTY) {
    return runClackPrompt(input, output, (io) =>
      options.secret ? password({ message, ...io }) : text({ message, ...io }),
    );
  }
  return readLineNonInteractive(input, output, message);
}

export async function askConfirm(
  input: TerminalInput,
  output: Writable & { columns?: number; isTTY?: boolean },
  message: string,
): Promise<boolean> {
  if (input.isTTY) {
    return runClackPrompt(input, output, (io) =>
      confirm({ message, initialValue: false, ...io }),
    );
  }
  const answer = await readLineNonInteractive(
    input,
    output,
    `${message} [y/N]`,
  );
  return /^[yY]/u.test(answer);
}

const stages = [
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
];

function failure(message: string): never {
  throw new Error(message);
}

async function writeState(file: string, content: string): Promise<void> {
  const handle = await open(file, "a+", 0o600);
  try {
    await handle.chmod(0o600);
    await handle.truncate(0);
    const bytes = Buffer.from(content);
    let position = 0;
    while (position < bytes.length) {
      const result = await handle.write(
        bytes,
        position,
        bytes.length - position,
        position,
      );
      if (result.bytesWritten === 0)
        failure(`Could not write setup state: ${file}`);
      position += result.bytesWritten;
    }
  } finally {
    await handle.close();
  }
}

export async function createStateStore(path: string): Promise<SetupState> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const handle = await open(path, "a+", 0o600);
  let content: string;
  try {
    await handle.chmod(0o600);
    content = await handle.readFile("utf8");
  } finally {
    await handle.close();
  }

  const values = new Map<string, string>();
  const trimmed = content.trim();
  if (trimmed !== "") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      failure(`Invalid setup state JSON: ${path}`);
    }
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      failure(`Invalid setup state JSON object: ${path}`);
    }
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "string") {
        values.set(key, value);
      }
    }
  }

  return {
    path,
    get: (key) => values.get(key),
    set: async (key, value) => {
      values.set(key, value);
      const serialized = `${JSON.stringify(Object.fromEntries(values), null, 2)}\n`;
      await writeState(path, serialized);
    },
  };
}

function normalizePem(value: string): string {
  const pem = value.replaceAll("\\n", "\n").trim();
  const rsa =
    pem.startsWith("-----BEGIN RSA PRIVATE KEY-----") &&
    pem.endsWith("-----END RSA PRIVATE KEY-----");
  const pkcs8 =
    pem.startsWith("-----BEGIN PRIVATE KEY-----") &&
    pem.endsWith("-----END PRIVATE KEY-----");
  if (!rsa && !pkcs8) {
    failure(
      "Invalid GitHub App private key PEM; expected PKCS#1 RSA or PKCS#8 PRIVATE KEY.",
    );
  }
  try {
    if (createPrivateKey(pem).asymmetricKeyType !== "rsa") {
      failure(
        "Invalid GitHub App private key PEM; an RSA private key is required.",
      );
    }
  } catch {
    failure(
      "Invalid GitHub App private key PEM; an RSA private key is required.",
    );
  }
  return pem;
}

function validPilot(value: string): boolean {
  return (
    /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(value) &&
    value.toLowerCase() !== CENTRAL_REPOSITORY.toLowerCase()
  );
}

function validWorkerUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.hostname.endsWith(".workers.dev") &&
      url.hostname !== "workers.dev" &&
      url.username === "" &&
      url.password === "" &&
      url.port === "" &&
      url.pathname === "/" &&
      url.search === "" &&
      url.hash === ""
    );
  } catch {
    return false;
  }
}

function cloudflareAccount(stdout: string): string | undefined {
  const parsed: unknown = JSON.parse(stdout);
  if (typeof parsed !== "object" || parsed === null || !("accounts" in parsed))
    return undefined;
  if (!Array.isArray(parsed.accounts) || parsed.accounts.length !== 1)
    return undefined;
  const account: unknown = parsed.accounts[0];
  if (typeof account !== "object" || account === null || !("id" in account))
    return undefined;
  return typeof account.id === "string" && account.id !== ""
    ? account.id
    : undefined;
}

async function isIgnoredStatePath(
  root: string,
  statePath: string,
): Promise<boolean> {
  try {
    const ignoredCacheReal = await realpath(resolve(root, ".cache"));
    const stateDirReal = await realpath(dirname(resolve(root, statePath)));
    return isWithin(ignoredCacheReal, stateDirReal);
  } catch {
    return false;
  }
}

function missingCommand(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export async function runSetupWizard(
  host: WizardHost,
  state: SetupState,
  options: { root?: string } = {},
): Promise<SetupResult> {
  const root = options.root ?? process.cwd();
  const centralUrl = `https://github.com/${CENTRAL_REPOSITORY}`;
  const result: SetupResult = { skipped: [], written: [] };
  let index = 0;

  function stage(): void {
    host.stage(
      ++index,
      stages.length,
      stages[index - 1] ?? failure("Missing setup stage"),
    );
  }

  async function capture(
    key: string,
    prompt: string,
    settings: {
      secret?: boolean;
      optional?: boolean;
      suggestion?: string;
    } = {},
  ): Promise<string> {
    const current = state.get(key);
    const answer = await host.ask({
      key,
      prompt,
      secret: settings.secret ?? false,
      current,
      suggestion: settings.suggestion,
    });
    const value = answer || current || settings.suggestion || "";
    if (value === "" && !settings.optional)
      failure(`${key} is required; rerun to continue.`);
    return value;
  }

  async function save(key: string, value: string): Promise<void> {
    if (value === "") return;
    await state.set(key, value);
    if (!result.written.includes(key)) result.written.push(key);
  }

  async function requireConfirm(message: string): Promise<void> {
    if (!(await host.confirm(message))) {
      failure("Stopped without claiming completion; rerun to continue.");
    }
  }

  async function githubSecret(key: string, value: string): Promise<void> {
    try {
      await host.run(
        "gh",
        ["secret", "set", key, "--repo", CENTRAL_REPOSITORY],
        { input: value },
      );
    } catch (error) {
      result.skipped.push(
        `Central GitHub Actions secret ${key}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async function githubVariable(key: string, value: string): Promise<void> {
    try {
      await host.run("gh", [
        "variable",
        "set",
        key,
        "--body",
        value,
        "--repo",
        CENTRAL_REPOSITORY,
      ]);
    } catch (error) {
      result.skipped.push(
        `Central GitHub Actions variable ${key}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  function wrangler(args: string[], input?: string): Promise<CommandResult> {
    const workerDir = join(root, "worker");
    return host.run(
      process.execPath,
      [
        join(workerDir, "node_modules", "wrangler", "bin", "wrangler.js"),
        ...args,
      ],
      {
        cwd: workerDir,
        ...(input === undefined ? {} : { input }),
        env: {
          CLOUDFLARE_ACCOUNT_ID: state.get("CLOUDFLARE_ACCOUNT_ID") ?? "",
          CLOUDFLARE_API_TOKEN: state.get("CLOUDFLARE_API_TOKEN") ?? "",
        },
      },
    );
  }

  const guaranteedIgnored = await isIgnoredStatePath(root, state.path);

  host.say("Private GitHub App provisioning (human owner only).");
  host.say(
    guaranteedIgnored
      ? `Values are kept in ${state.path} (git-ignored, private); remove it after setup if undesired.`
      : `Warning: values are kept in custom path ${state.path} (private, not guaranteed to be git-ignored); keep it out of Git and remove it after setup.`,
  );

  stage();
  host.say(
    "The App is private: install only on repositories owned by Soulike.",
  );
  host.step(
    "You need GitHub App management rights and central Actions secrets/variables access.",
  );
  host.step(
    "Install dependencies: pnpm install --frozen-lockfile --ignore-scripts.",
  );
  host.step(
    "If available, cf auth login reuses your Cloudflare CLI session for account discovery.",
  );
  await host.open(centralUrl);
  const pilot = await capture(
    "PILOT_REPOSITORY",
    "Public pilot consumer (owner/repository; distinct from central):",
  );
  if (!validPilot(pilot))
    failure("Enter a distinct owner/repository, for example Soulike/pilot.");
  await requireConfirm(
    `Is ${pilot} public and owned by Soulike, with permission to install the App?`,
  );
  await save("PILOT_REPOSITORY", pilot);
  await host.open(`https://github.com/${pilot}`);

  stage();
  await host.open("https://dash.cloudflare.com/");
  host.step(
    "Sign in or create a Cloudflare account; select Workers & Pages and activate Workers Free if prompted.",
  );
  host.step(
    "The wizard uses cf auth whoami when available; with several accounts, run cf accounts list or copy the ID from the dashboard.",
  );
  let accountSuggestion: string | undefined;
  try {
    const response = await host.run("cf", ["auth", "whoami", "--json"], {
      capture: true,
    });
    accountSuggestion = cloudflareAccount(response.stdout);
  } catch (error) {
    if (!missingCommand(error))
      host.say(
        "cf account discovery unavailable; enter the Account ID from the dashboard.",
      );
  }
  const account = await capture(
    "CLOUDFLARE_ACCOUNT_ID",
    "Cloudflare Account ID (hidden; GitHub stores it as a secret):",
    {
      secret: true,
      ...(accountSuggestion === undefined
        ? {}
        : { suggestion: accountSuggestion }),
    },
  );
  await save("CLOUDFLARE_ACCOUNT_ID", account);

  stage();
  await host.open(`https://dash.cloudflare.com/${account}`);
  await host.open(
    "https://dash.cloudflare.com/?to=/:account/settings/profile/api-tokens",
  );
  host.step(
    "Profile → Settings → User settings → API credentials → API tokens → Create token.",
  );
  host.step(
    "Create an account-scoped custom token: Account → Workers Scripts: Edit only; no zone or account-wide write.",
  );
  const token = await capture(
    "CLOUDFLARE_API_TOKEN",
    "Cloudflare API token (hidden):",
    { secret: true },
  );
  await save("CLOUDFLARE_API_TOKEN", token);
  await host.open(`${centralUrl}/settings/secrets/actions`);
  if (
    await host.confirm(
      "Write/replace CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in central GitHub Actions?",
    )
  ) {
    await githubSecret("CLOUDFLARE_API_TOKEN", token);
    await githubSecret("CLOUDFLARE_ACCOUNT_ID", account);
  } else {
    result.skipped.push(
      "Central GitHub Actions secrets CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID",
    );
  }

  stage();
  host.step(
    "Deploy the Worker from this checkout with pinned local Wrangler and the captured Cloudflare token.",
  );
  await requireConfirm(
    "Deploy ai-review-webhook to the selected Cloudflare account now?",
  );
  await wrangler(["deploy"]);
  await host.open(
    `https://dash.cloudflare.com/${account}/workers/services/view/${WORKER_NAME}`,
  );
  const workerUrl = await capture(
    "WORKER_URL",
    "Full public Worker URL (including https://):",
  );
  if (!validWorkerUrl(workerUrl))
    failure("Use the exact HTTPS workers.dev URL printed by Wrangler.");
  await save("WORKER_URL", workerUrl);

  stage();
  await host.open("https://github.com/settings/apps");
  host.step(
    "Generate a random secret, e.g. openssl rand -hex 32 in another terminal.",
  );
  host.step(
    "Use it for both the App's Webhook secret and Worker GITHUB_WEBHOOK_SECRET.",
  );
  const webhookSecret = await capture(
    "GITHUB_WEBHOOK_SECRET",
    "Paste the generated webhook secret (hidden):",
    { secret: true },
  );
  await save("GITHUB_WEBHOOK_SECRET", webhookSecret);

  stage();
  await host.open("https://github.com/settings/apps/new");
  host.step(
    "Settings → Developer settings → GitHub Apps → New GitHub App; choose a unique name (e.g. AI Review).",
  );
  host.step(
    `Homepage URL: ${centralUrl}. Choose Only on this account (private); leave user OAuth/device flow off.`,
  );
  host.step(
    `Webhook: Active; URL: ${workerUrl}; Webhook secret: the generated value; enable SSL verification.`,
  );
  host.step(
    "Repository permissions: Actions: Read & write; Contents: Read-only; Pull requests: Read & write; Issues: Read & write; Checks: Read & write.",
  );
  host.step(
    "Also: Statuses: Read-only; Discussions: Read-only; Security events: Read-only; Vulnerability alerts: Read-only; Metadata: Read-only (automatic).",
  );
  host.say(
    "Actions: write is global and required for workflow_dispatch; only the central token requests actions: write.",
  );
  host.say(
    "Consumer tokens request checks: write, metadata: read and pull_requests: read; no Actions: write or Contents: write.",
  );
  host.say("contents: write is never granted.");
  host.step(
    "Subscribe to: Check run (check_run), Issue comment (issue_comment), Pull request (pull_request). Create GitHub App.",
  );
  const appId = await capture(
    "GITHUB_APP_ID",
    "Numeric App ID (from General/About; not the Client ID):",
  );
  if (!/^[0-9]+$/u.test(appId)) failure("Enter the numeric GitHub App ID.");
  const slug = await capture(
    "AI_REVIEW_APP_SLUG",
    "App slug from https://github.com/apps/<slug> (before [bot]):",
  );
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/u.test(slug))
    failure("Enter the lowercase App URL slug, not its display name.");
  const clientId = await capture(
    "AI_REVIEW_APP_CLIENT_ID",
    "Client ID (starts Iv, from General/About; not the numeric App ID):",
  );
  await save("GITHUB_APP_ID", appId);
  await save("AI_REVIEW_APP_SLUG", slug);
  await save("AI_REVIEW_APP_CLIENT_ID", clientId);
  await host.open(`${centralUrl}/settings/variables/actions`);
  if (
    await host.confirm(
      "Write/replace central GitHub Actions variables AI_REVIEW_APP_CLIENT_ID and AI_REVIEW_APP_SLUG?",
    )
  ) {
    await githubVariable("AI_REVIEW_APP_CLIENT_ID", clientId);
    await githubVariable("AI_REVIEW_APP_SLUG", slug);
  } else {
    result.skipped.push(
      "Central GitHub Actions variables AI_REVIEW_APP_CLIENT_ID and AI_REVIEW_APP_SLUG",
    );
  }

  stage();
  await host.open(`https://github.com/settings/apps/${slug}`);
  host.step(
    "Edit → Credentials → Key pairs → New key; GitHub downloads a .pem file once. Keep it private.",
  );
  host.step(
    "Paste the full PEM as one line with literal \\n separators, or press Enter and supply its local path (hidden).",
  );
  let privateKey = await capture(
    "GITHUB_APP_PRIVATE_KEY",
    "App PEM (hidden; Enter keeps saved or asks for a file):",
    { secret: true, optional: true },
  );
  if (privateKey === "") {
    const pemPath = await capture(
      "PEM_PATH",
      "Local downloaded .pem file path (hidden):",
      { secret: true },
    );
    privateKey = await host.readFile(pemPath);
  }
  privateKey = normalizePem(privateKey);
  await save("GITHUB_APP_PRIVATE_KEY", privateKey.replaceAll("\n", "\\n"));
  await host.open(`${centralUrl}/settings/secrets/actions`);
  if (
    await host.confirm(
      "Write/replace central GitHub Actions secret AI_REVIEW_APP_PRIVATE_KEY?",
    )
  ) {
    await githubSecret("AI_REVIEW_APP_PRIVATE_KEY", privateKey);
  } else {
    result.skipped.push(
      "Central GitHub Actions secret AI_REVIEW_APP_PRIVATE_KEY",
    );
  }

  stage();
  await host.open(`https://github.com/apps/${slug}/installations/new`);
  host.step(
    `Install on Soulike; select Only select repositories and choose ${CENTRAL_REPOSITORY}.`,
  );
  host.step(
    "Approve requested permissions if prompted; this is the fixed central dispatch target.",
  );
  await requireConfirm(`Did you install the App on ${CENTRAL_REPOSITORY}?`);

  stage();
  await host.open("https://github.com/settings/installations");
  host.step(
    `Configure the App installation; select public pilot ${pilot} in addition to the central repository.`,
  );
  host.step(
    "Keep both selected; approve updated permissions if prompted. Do not add private repositories.",
  );
  await host.open(`https://github.com/${pilot}`);
  await requireConfirm(
    `Did you install the same App on ${pilot} without removing the central installation?`,
  );

  stage();
  await host.open(
    `https://dash.cloudflare.com/${account}/workers/services/view/${WORKER_NAME}/settings`,
  );
  host.step(
    "Wrangler sets GITHUB_APP_ID and AI_REVIEW_APP_SLUG as public Worker variables in one deployment.",
  );
  host.step(
    "Wrangler bulk-sets GITHUB_APP_PRIVATE_KEY and GITHUB_WEBHOOK_SECRET through stdin; secrets never enter command arguments.",
  );
  if (
    await host.confirm(
      "Deploy the two public Cloudflare variables with local Wrangler?",
    )
  ) {
    await wrangler([
      "deploy",
      "--keep-vars",
      "--var",
      `GITHUB_APP_ID:${appId}`,
      "--var",
      `AI_REVIEW_APP_SLUG:${slug}`,
    ]);
  } else {
    host.step(
      "Set GITHUB_APP_ID and AI_REVIEW_APP_SLUG as text variables in the dashboard.",
    );
    await requireConfirm("Did you set both public dashboard variables?");
  }
  if (
    await host.confirm(
      "Write/replace the two Cloudflare Worker secrets with local Wrangler?",
    )
  ) {
    try {
      await wrangler(
        ["secret", "bulk"],
        JSON.stringify({
          GITHUB_APP_PRIVATE_KEY: privateKey,
          GITHUB_WEBHOOK_SECRET: webhookSecret,
        }),
      );
    } catch (error) {
      result.skipped.push(
        `Cloudflare Worker secrets: ${error instanceof Error ? error.message : String(error)}`,
      );
      host.say(
        "Set GITHUB_APP_PRIVATE_KEY and GITHUB_WEBHOOK_SECRET in the dashboard if Wrangler failed.",
      );
    }
  } else {
    host.step(
      "Set GITHUB_APP_PRIVATE_KEY and GITHUB_WEBHOOK_SECRET as secrets in the dashboard.",
    );
    await requireConfirm(
      "Did you set both Cloudflare secrets in the dashboard?",
    );
  }

  stage();
  await host.open("https://platform.deepseek.com/api_keys");
  await host.open("https://app.tavily.com/home");
  host.step(
    "Create/copy DeepSeek and/or Tavily; DeepSeek wins when both are configured. At least one is required.",
  );
  host.step(
    "Search credentials stay in central GitHub Actions, not in the consumer or Cloudflare.",
  );
  const deepseek = await capture(
    "DEEPSEEK_API_KEY",
    "DEEPSEEK_API_KEY (hidden; Enter keeps saved or skips):",
    { secret: true, optional: true },
  );
  const tavily = await capture(
    "TAVILY_API_KEY",
    "TAVILY_API_KEY (hidden; Enter keeps saved or skips):",
    { secret: true, optional: true },
  );
  if (deepseek === "" && tavily === "")
    failure("Configure at least one search credential to enable reviews.");
  await save("DEEPSEEK_API_KEY", deepseek);
  await save("TAVILY_API_KEY", tavily);
  await host.open(`${centralUrl}/settings/secrets/actions`);
  if (
    await host.confirm("Write/replace configured search secrets centrally?")
  ) {
    if (deepseek !== "") await githubSecret("DEEPSEEK_API_KEY", deepseek);
    if (tavily !== "") await githubSecret("TAVILY_API_KEY", tavily);
  } else {
    result.skipped.push(
      "Central GitHub Actions search secrets: configured DEEPSEEK_API_KEY and/or TAVILY_API_KEY",
    );
  }

  stage();
  await host.open(`https://github.com/settings/apps/${slug}/advanced`);
  host.step(
    `In App settings → Advanced → Recent deliveries, inspect a delivery for ${pilot}; resolve signature/403/502 failures.`,
  );
  await host.open(`https://github.com/${pilot}/pulls`);
  host.step(
    "Open a fresh non-draft public pilot PR as a collaborator; check AI Review, Details, and the COMMENT review.",
  );
  host.step(
    "Require the exact AI Review Check Run in the pilot's Settings → Rules → Rulesets (or branch protection).",
  );
  host.step(
    "During coexistence, disable only the pilot's legacy caller before enabling the App to avoid duplicate reviews.",
  );
  await host.open(`${centralUrl}/actions/workflows/app-review.yml`);
  host.say(
    "No live deployment or review was verified by this wizard; complete the manual checks above.",
  );
  if (result.skipped.length > 0) {
    host.say("Still to do by hand:");
    for (const skipped of result.skipped) host.say(`- ${skipped}`);
  } else {
    host.say("Setup complete.");
  }
  return result;
}
