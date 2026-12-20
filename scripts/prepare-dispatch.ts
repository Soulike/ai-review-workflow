import { appendFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import {
  dispatchInputError,
  prepareDispatch,
  type DispatchInput,
  type DispatchResult,
} from "./lib/repository-review-config.ts";

function environment(
  env: NodeJS.ProcessEnv,
  ...names: string[]
): string | undefined {
  for (const name of names) {
    if (env[name] !== undefined) return env[name];
  }
  return undefined;
}

function inputFromEnvironment(env: NodeJS.ProcessEnv): DispatchInput {
  const number =
    environment(env, "AI_REVIEW_PR_NUMBER", "PR_NUMBER", "INPUT_PR_NUMBER") ??
    "";
  return {
    repo:
      environment(
        env,
        "AI_REVIEW_REPO",
        "AI_REVIEW_REPOSITORY",
        "REPO",
        "INPUT_REPO",
        "GITHUB_REPOSITORY",
      ) ?? "",
    prNumber: /^[1-9][0-9]*$/u.test(number) ? Number(number) : 0,
    baseSha:
      environment(env, "AI_REVIEW_BASE_SHA", "BASE_SHA", "INPUT_BASE_SHA") ??
      "",
    headSha:
      environment(env, "AI_REVIEW_HEAD_SHA", "HEAD_SHA", "INPUT_HEAD_SHA") ??
      "",
    token:
      environment(env, "GITHUB_TOKEN", "GH_TOKEN", "AI_REVIEW_TOKEN") ?? "",
    apiBaseUrl: environment(env, "GITHUB_API_URL", "AI_REVIEW_API_URL") ?? "",
    forceFull:
      environment(
        env,
        "AI_REVIEW_FORCE_FULL",
        "FORCE_FULL",
        "INPUT_FORCE_FULL",
      ) === "true",
    deepseekApiKey: env.DEEPSEEK_API_KEY ?? "",
    tavilyApiKey: env.TAVILY_API_KEY ?? "",
  };
}

function forceFullArguments(args: string[]): string[] {
  return args.flatMap((arg, index) => {
    if (arg === "true" || arg === "false") {
      return args[index - 1] === "--force-full" ||
        args[index - 1] === "--force_full"
        ? []
        : [arg];
    }
    if (arg !== "--force-full" && arg !== "--force_full") return [arg];
    const next = args[index + 1];
    return [
      next === "true" || next === "false" ? `${arg}=${next}` : `${arg}=true`,
    ];
  });
}

function githubOutput(result: DispatchResult): string {
  const values = Object.entries(result);
  return values
    .map(([key, value]) => {
      const text = value === null ? "" : String(value);
      if (!text.includes("\n") && !text.includes("\r"))
        return `${key}=${text}\n`;
      let delimiter = "AI_REVIEW_VALUE";
      while (text.split(/\r\n|\r|\n/u).includes(delimiter)) delimiter += "_";
      return `${key}<<${delimiter}\n${text}\n${delimiter}\n`;
    })
    .join("");
}

async function main(): Promise<void> {
  const environmentInput = inputFromEnvironment(process.env);
  let input = environmentInput;
  let output = process.env.GITHUB_OUTPUT;
  let result: DispatchResult;
  try {
    const { values } = parseArgs({
      args: forceFullArguments(process.argv.slice(2)),
      options: {
        repo: { type: "string" },
        repository: { type: "string" },
        "pr-number": { type: "string" },
        "base-sha": { type: "string" },
        "head-sha": { type: "string" },
        "api-base-url": { type: "string" },
        token: { type: "string" },
        "force-full": { type: "string" },
        force_full: { type: "string" },
        "github-output": { type: "string" },
      },
    });
    const repo = values.repo ?? values.repository ?? input.repo;
    const number = values["pr-number"];
    const forceFull =
      values["force-full"] ??
      values.force_full ??
      environment(
        process.env,
        "AI_REVIEW_FORCE_FULL",
        "FORCE_FULL",
        "INPUT_FORCE_FULL",
      );
    if (
      forceFull !== undefined &&
      forceFull !== "" &&
      forceFull !== "true" &&
      forceFull !== "false"
    ) {
      throw new Error("force_full must be true or false.");
    }
    input = {
      ...input,
      repo,
      prNumber:
        number === undefined
          ? input.prNumber
          : /^[1-9][0-9]*$/u.test(number)
            ? Number(number)
            : 0,
      baseSha: values["base-sha"] ?? input.baseSha,
      headSha: values["head-sha"] ?? input.headSha,
      token: values.token ?? input.token,
      apiBaseUrl: values["api-base-url"] ?? input.apiBaseUrl,
      forceFull: forceFull === "true",
    };
    output = values["github-output"] ?? output;
    result = await prepareDispatch(input);
  } catch (error) {
    result = dispatchInputError(
      input,
      "arguments",
      error instanceof Error ? error.message : String(error),
    );
  }
  if (output !== undefined && output.length > 0) {
    try {
      await appendFile(output, githubOutput(result), "utf8");
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      result = dispatchInputError(
        input,
        "github_output",
        `Could not write GITHUB_OUTPUT: ${detail}`,
      );
    }
  }
  console.log(JSON.stringify(result));
  if (result.state === "error") process.exitCode = 1;
}

await main();
