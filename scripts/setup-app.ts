import { chmod, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import open from "open";
import {
  askConfirm,
  askPrompt,
  createStateStore,
  runCommand,
  runSetupWizard,
  type WizardHost,
} from "./lib/setup-app.ts";

const root = fileURLToPath(new URL("../", import.meta.url));

export interface BrowserProcess {
  readonly exitCode?: number | null;
  readonly signalCode?: NodeJS.Signals | null;
  once(event: "error", listener: (error: Error) => void): unknown;
  once(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
}

export async function openUrl(
  url: string,
  options: {
    interactive?: boolean;
    opener?: (target: string) => Promise<BrowserProcess>;
    output?: (message: string) => void;
    warn?: (message: string) => void;
  } = {},
): Promise<void> {
  const opener = options.opener ?? open;
  const output = options.output ?? console.log;
  const warn = options.warn ?? console.warn;
  const interactive =
    options.interactive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (!interactive) {
    output(`Open manually: ${url}`);
    return;
  }
  output(`Opening ${url} (open it manually if the browser does not launch).`);
  const reportExit = (
    code: number | null,
    signal: NodeJS.Signals | null = null,
  ) => {
    if (code !== 0) {
      warn(
        `Browser launcher exited ${code ?? signal ?? "without a status"}; open manually: ${url}`,
      );
    }
  };
  try {
    const child = await opener(url);
    if (
      (child.exitCode !== undefined && child.exitCode !== null) ||
      (child.signalCode !== undefined && child.signalCode !== null)
    ) {
      reportExit(child.exitCode ?? null, child.signalCode ?? null);
      return;
    }
    child.once("error", (error: Error) => {
      warn(`Could not open ${url}: ${error.message}`);
    });
    child.once("exit", reportExit);
  } catch (error) {
    warn(
      `Could not open ${url}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

const host: WizardHost = {
  say: (message) => console.log(`  ${message}`),
  step: (message) => console.log(`  • ${message}`),
  stage: (index, total, title) =>
    console.log(`\n▸ Stage ${index}/${total} · ${title}`),
  open: openUrl,
  ask: (options) => askPrompt(process.stdin, process.stdout, options),
  confirm: (message) => askConfirm(process.stdin, process.stdout, message),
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
  const defaultPath = join(
    root,
    ".cache",
    "ai-review-provisioning",
    "state.json",
  );
  const configured = process.env.SETUP_STATE_FILE ?? process.env.ENV_FILE;
  const statePath =
    configured && configured.trim() !== "" ? configured : defaultPath;
  if (statePath === defaultPath) {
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
