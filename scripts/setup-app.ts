import { spawn } from "node:child_process";
import { chmod, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createStateStore,
  readAnswer,
  runCommand,
  runSetupWizard,
  type WizardHost,
} from "./lib/setup-app.ts";

const root = fileURLToPath(new URL("../", import.meta.url));

async function openUrl(url: string): Promise<void> {
  const candidates =
    process.platform === "darwin"
      ? [["open", url]]
      : process.platform === "win32"
        ? [["rundll32", "url.dll,FileProtocolHandler", url]]
        : [
            ["wslview", url],
            ["xdg-open", url],
          ];
  for (const [executable, ...args] of candidates) {
    if (executable === undefined) continue;
    try {
      await new Promise<void>((resolve, reject) => {
        const child = spawn(executable, args, {
          detached: true,
          stdio: "ignore",
        });
        child.once("error", reject);
        child.once("spawn", () => {
          child.unref();
          resolve();
        });
      });
      return;
    } catch (error) {
      if (!(
        error instanceof Error &&
        "code" in error &&
        error.code === "ENOENT"
      )) {
        console.warn(
          `Could not open ${url}: ${error instanceof Error ? error.message : String(error)}`,
        );
        return;
      }
    }
  }
  console.warn(`Could not open a browser; visit ${url}`);
}

const host: WizardHost = {
  say: (message) => console.log(`  ${message}`),
  step: (message) => console.log(`  • ${message}`),
  stage: (index, total, title) =>
    console.log(`\n▸ Stage ${index}/${total} · ${title}`),
  open: openUrl,
  ask: (options) =>
    readAnswer(
      process.stdin,
      process.stdout,
      options,
      Boolean(process.stdin.isTTY && process.stdout.isTTY),
    ),
  confirm: async (message) => {
    const answer = await readAnswer(
      process.stdin,
      process.stdout,
      {
        key: "CONFIRM",
        prompt: `${message} [y/N]`,
        secret: false,
        current: undefined,
        suggestion: undefined,
      },
      Boolean(process.stdin.isTTY && process.stdout.isTTY),
    );
    return /^[yY]/u.test(answer);
  },
  readFile: (path) => readFile(path, "utf8"),
  run: (executable, args, options) =>
    runCommand(executable, args, { cwd: root, ...options }),
};

async function main(): Promise<void> {
  if (process.argv.slice(2).some((arg) => arg === "--help" || arg === "-h")) {
    console.log(
      "pnpm setup:app\nInteractive Private GitHub App provisioning (human owner only).\nUses cf for Cloudflare account discovery and pinned Wrangler for Worker deployment, variables, and secrets.",
    );
    return;
  }
  const statePath =
    process.env.ENV_FILE && process.env.ENV_FILE !== ".env"
      ? process.env.ENV_FILE
      : join(root, ".cache", "ai-review-provisioning", "values.env");
  if (
    statePath === join(root, ".cache", "ai-review-provisioning", "values.env")
  ) {
    await mkdir(join(root, ".cache", "ai-review-provisioning"), {
      recursive: true,
      mode: 0o700,
    });
    await chmod(join(root, ".cache", "ai-review-provisioning"), 0o700);
  }
  const state = await createStateStore(statePath);
  await runSetupWizard(host, state, { root });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
