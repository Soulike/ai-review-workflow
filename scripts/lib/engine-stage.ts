import { Octokit } from "@octokit/rest";

export type EngineStage =
  "engine" | "threat-detection" | "comment-memory" | "publication";

type Job = {
  name?: string;
  conclusion?: string;
  steps?: Array<{ name?: string; conclusion?: string }>;
};

export function engineStage(jobs: unknown): EngineStage | undefined {
  if (!Array.isArray(jobs)) return undefined;
  const failed = jobs.filter(
    (job): job is Job =>
      typeof job === "object" &&
      job !== null &&
      "conclusion" in job &&
      job.conclusion === "failure",
  );
  for (const job of failed) {
    const name = job.name?.split(" / ").at(-1);
    if (name === "detection") return "threat-detection";
    if (name === "safe_outputs") return "publication";
    if (name === "agent") {
      for (const step of job.steps ?? []) {
        if (step.conclusion !== "failure") continue;
        if (
          step.name ===
            "Hydrate consumer comment memory with the scoped App token" ||
          step.name === "Verify comment-memory origin"
        )
          return "comment-memory";
        if (step.name === "Prepare trusted review evidence") return "engine";
      }
    }
    if (
      name === "Validate AI review verdict" &&
      job.steps?.some(
        (step) =>
          step.conclusion === "failure" &&
          step.name === "Verify review publication",
      )
    )
      return "publication";
  }
  return failed.some((job) => job.name?.split(" / ").at(-1) === "agent")
    ? "engine"
    : undefined;
}

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") end--;
  return value.slice(0, end);
}

export async function fetchEngineStage(
  api: string,
  repository: string,
  run: string,
  token: string,
): Promise<EngineStage | undefined> {
  const [owner, repo, extra] = repository.split("/");
  if (!owner || !repo || extra !== undefined) {
    throw new Error("Repository must be a GitHub owner/repo slug.");
  }
  const runId = Number(run);
  if (!/^[1-9][0-9]*$/u.test(run) || !Number.isSafeInteger(runId)) {
    throw new Error("Workflow run ID must be a positive integer.");
  }
  const octokit = new Octokit({
    auth: token,
    baseUrl: trimTrailingSlashes(api),
    userAgent: "Soulike-ai-review-workflow",
    request: {
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    },
    log: {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
    },
  });
  const jobs: unknown[] = [];
  let failed = false;
  let status: number | undefined;
  try {
    for await (const page of octokit.paginate.iterator(
      octokit.rest.actions.listJobsForWorkflowRun,
      {
        owner,
        repo,
        run_id: runId,
        per_page: 100,
      },
    )) {
      const raw: unknown = page.data;
      const items: unknown[] = Array.isArray(raw)
        ? raw
        : typeof raw === "object" &&
            raw !== null &&
            "jobs" in raw &&
            Array.isArray(raw.jobs)
          ? raw.jobs
          : [];
      jobs.push(...items);
    }
  } catch (error: unknown) {
    failed = true;
    status =
      typeof error === "object" &&
      error !== null &&
      "status" in error &&
      typeof error.status === "number" &&
      "response" in error &&
      error.response !== undefined
        ? error.status
        : undefined;
  }
  if (failed) {
    throw new Error(
      status === undefined
        ? "GitHub Actions job lookup failed."
        : `GitHub Actions job lookup failed (${status}).`,
    );
  }
  return engineStage(jobs);
}
