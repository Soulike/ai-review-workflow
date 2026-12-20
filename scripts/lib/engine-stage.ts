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

export async function fetchEngineStage(
  api: string,
  repository: string,
  run: string,
  token: string,
): Promise<EngineStage | undefined> {
  const jobs: unknown[] = [];
  for (let page = 1; ; page++) {
    const url = new URL(
      `${api.replace(/\/+$/u, "")}/repos/${repository}/actions/runs/${encodeURIComponent(run)}/jobs`,
    );
    url.searchParams.set("per_page", "100");
    url.searchParams.set("page", String(page));
    const response = await fetch(url, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
      },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok)
      throw new Error(`GitHub Actions job lookup failed (${response.status}).`);
    const data: unknown = await response.json();
    if (
      typeof data !== "object" ||
      data === null ||
      !("jobs" in data) ||
      !Array.isArray(data.jobs)
    )
      throw new Error("GitHub Actions returned invalid jobs.");
    jobs.push(...data.jobs);
    if (data.jobs.length < 100) return engineStage(jobs);
  }
}
