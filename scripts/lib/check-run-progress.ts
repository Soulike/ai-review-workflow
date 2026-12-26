import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { Octokit } from "@octokit/rest";
import { isMap, parseDocument } from "yaml";

const MAX_OUTPUT_LENGTH = 65_000;

type WorkflowJob = Awaited<
  ReturnType<Octokit["rest"]["actions"]["listJobsForWorkflowRunAttempt"]>
>["data"]["jobs"][number];

export type FailedJob = {
  readonly job: string;
  readonly steps: readonly string[];
};

export type FinalProgress = {
  readonly table: string;
  readonly failedJobs: readonly FailedJob[];
};

type ProgressOptions = {
  repository: string;
  runId: string | number;
  runAttempt: string | number;
  token: string;
  syncJob: string;
  reportJob: string;
  workflowPath?: string | URL;
  apiBaseUrl?: string;
  intervalMs?: number;
  requestTimeoutMs?: number;
  settleTimeoutMs?: number;
  warn?: (message: string) => void;
  now?: () => number;
};

type Consumer = {
  repository: string;
  checkRunId: string | number;
  token: string;
  model: string;
  reasoningEffort: string;
  searchBackend: string;
};

export class CheckRunProgress {
  private readonly options: ProgressOptions;
  private readonly repository: { owner: string; repo: string };
  private readonly runId: number;
  private readonly runAttempt: number;
  private readonly intervalMs: number;
  private readonly requestTimeoutMs: number;
  private readonly settleTimeoutMs: number;
  private readonly warn: (message: string) => void;
  private readonly now: () => number;
  private readonly runUrl: string;

  public static fromEnvironment(env: NodeJS.ProcessEnv): CheckRunProgress {
    const required = (key: string): string => {
      const value = env[key];
      if (value === undefined || value.trim() === "") {
        throw new Error(`${key} is required for Check Run progress.`);
      }
      return value;
    };
    return new CheckRunProgress({
      repository: required("GITHUB_REPOSITORY"),
      runId: required("GITHUB_RUN_ID"),
      runAttempt: required("GITHUB_RUN_ATTEMPT"),
      token: required("GH_TOKEN"),
      syncJob: required("AI_REVIEW_PROGRESS_JOB"),
      reportJob: required("AI_REVIEW_REPORT_JOB"),
      ...(env.GITHUB_API_URL ? { apiBaseUrl: env.GITHUB_API_URL } : {}),
    });
  }

  public constructor(options: ProgressOptions) {
    this.options = { ...options };
    this.repository = this.parseRepository(options.repository);
    this.runId = this.positiveInteger(options.runId, "Workflow run ID");
    this.runAttempt = this.positiveInteger(options.runAttempt, "Run attempt");
    this.intervalMs = this.positiveInteger(
      options.intervalMs ?? 15_000,
      "Poll interval",
    );
    this.requestTimeoutMs = this.positiveInteger(
      options.requestTimeoutMs ?? 10_000,
      "Polling request budget",
    );
    this.settleTimeoutMs = this.positiveInteger(
      options.settleTimeoutMs ?? 35_000,
      "Reporter handoff timeout",
    );
    this.warn =
      options.warn ?? ((message) => console.warn(`::warning::${message}`));
    this.now = options.now ?? Date.now;
    this.runUrl = `https://github.com/${options.repository}/actions/runs/${this.runId}/attempts/${this.runAttempt}`;
  }

  public async sync(consumer: Consumer): Promise<void> {
    const names = await this.jobNames();
    const target = this.parseRepository(consumer.repository);
    const checkRunId = this.positiveInteger(
      consumer.checkRunId,
      "Check Run ID",
    );
    const client = this.client(consumer.token);
    let failures = 0;
    for (;;) {
      const started = performance.now();
      const signal = AbortSignal.timeout(this.requestTimeoutMs);
      try {
        const jobs = await this.jobs(signal);
        // Reusable-workflow jobs appear lazily; only the outer reporter marks handoff.
        if (jobs.some((job) => job.name === names.report)) return;
        const { data: check } = await client.rest.checks.get({
          ...target,
          check_run_id: checkRunId,
          request: { signal },
        });
        if (check.status === "completed") return;
        const now = this.now();
        const heading = [
          `[Open central Actions run](${this.runUrl})`,
          "",
          `Model: ${this.text(consumer.model)}`,
          `Reasoning effort: ${this.text(consumer.reasoningEffort)}`,
          `Search backend: ${this.text(consumer.searchBackend)}`,
          `Last updated (UTC): ${new Date(now).toISOString()}`,
          "",
          "",
        ].join("\n");
        signal.throwIfAborted();
        await client.rest.checks.update({
          ...target,
          check_run_id: checkRunId,
          details_url: this.runUrl,
          output: {
            title: "AI Review: running",
            summary:
              heading +
              this.table(jobs, names, now, MAX_OUTPUT_LENGTH - heading.length),
          },
          request: { signal },
        });
        failures = 0;
      } catch (error: unknown) {
        failures++;
        const status = this.httpStatus(error);
        const stop =
          status === 401 || status === 403 || status === 404 || failures >= 3;
        this.warn(
          `Review progress update failed${status === undefined ? " (network, timeout, or rendering error)" : ` (HTTP ${status})`}; ${stop ? "stopping optional updates" : "retrying on the next poll"}.`,
        );
        if (stop) return;
      }
      await delay(Math.max(0, this.intervalMs - (performance.now() - started)));
    }
  }

  public async finish(): Promise<FinalProgress | undefined> {
    const names = await this.jobNames();
    const deadline = performance.now() + this.settleTimeoutMs;
    let jobs: WorkflowJob[] = [];
    try {
      for (;;) {
        const remaining = deadline - performance.now();
        if (remaining <= 0) break;
        jobs = await this.jobs(
          AbortSignal.timeout(
            Math.max(1, Math.min(this.requestTimeoutMs, Math.ceil(remaining))),
          ),
        );
        const synchronizer = jobs.find((job) => job.name === names.sync);
        if (synchronizer === undefined || synchronizer.status === "completed") {
          return this.finalProgress(jobs, names, this.now());
        }
        const remainingAfterLookup = deadline - performance.now();
        await delay(
          Math.min(this.intervalMs, Math.max(0, remainingAfterLookup)),
        );
        // A budget-sized sleep is the last poll even if its timer wakes slightly early.
        if (remainingAfterLookup <= this.intervalMs) break;
      }
      this.warn(
        "Progress synchronizer did not finish before the reporting deadline; publishing the terminal outcome.",
      );
      return this.finalProgress(jobs, names, this.now());
    } catch (error: unknown) {
      const status = this.httpStatus(error);
      this.warn(
        `Final review job lookup failed${status === undefined ? " (network, timeout, or rendering error)" : ` (HTTP ${status})`}; omitting optional timing details.`,
      );
      return undefined;
    }
  }

  private async jobNames(): Promise<{ sync: string; report: string }> {
    const document = parseDocument(
      await readFile(
        this.options.workflowPath ??
          new URL("../../.github/workflows/app-review.yml", import.meta.url),
        "utf8",
      ),
    );
    if (document.errors.length > 0) {
      throw new Error("Cannot parse the outer review workflow.");
    }
    const name = (id: string): string => {
      const job = document.getIn(["jobs", id]);
      if (!isMap(job)) {
        throw new Error(
          "A referenced progress job is missing from the workflow.",
        );
      }
      const value: unknown = job.get("name");
      if (value === undefined) return id;
      if (
        typeof value !== "string" ||
        value.trim() === "" ||
        value.includes("${{")
      ) {
        throw new Error(
          "Progress job names must be non-empty literal strings.",
        );
      }
      return value;
    };
    return {
      sync: name(this.options.syncJob),
      report: name(this.options.reportJob),
    };
  }

  private jobs(signal: AbortSignal): Promise<WorkflowJob[]> {
    // Pagination rebuilds page arguments; client defaults retain the shared deadline.
    const client = this.client(this.options.token, signal);
    return client.paginate(client.rest.actions.listJobsForWorkflowRunAttempt, {
      ...this.repository,
      run_id: this.runId,
      attempt_number: this.runAttempt,
      per_page: 100,
    });
  }

  private finalProgress(
    jobs: WorkflowJob[],
    names: { sync: string; report: string },
    now: number,
  ): FinalProgress {
    return {
      table: this.table(jobs, names, now),
      failedJobs: this.failedJobs(jobs, names),
    };
  }

  private isExcluded(
    job: WorkflowJob,
    names: { sync: string; report: string },
  ): boolean {
    return (
      job.conclusion === "skipped" ||
      job.name === names.sync ||
      job.name === names.report
    );
  }

  private failedStepNames(job: WorkflowJob): string[] {
    return (job.steps ?? [])
      .filter((step) => step.conclusion === "failure")
      .map((step) => step.name)
      .filter((name) => name.trim() !== "");
  }

  private failedJobs(
    jobs: WorkflowJob[],
    names: { sync: string; report: string },
  ): FailedJob[] {
    return jobs
      .filter(
        (job) => !this.isExcluded(job, names) && job.conclusion === "failure",
      )
      .map((job) => ({
        job: job.name,
        steps: this.failedStepNames(job),
      }));
  }

  private table(
    jobs: WorkflowJob[],
    names: { sync: string; report: string },
    now: number,
    limit = MAX_OUTPUT_LENGTH,
  ): string {
    const rows = [
      "| Job | Status / conclusion | Elapsed | Step |",
      "| --- | --- | --- | --- |",
    ];
    let length = rows.join("\n").length;
    const truncated = `\n\nProgress table truncated; [open the central Actions run](${this.runUrl}) for all jobs.`;
    if (length + truncated.length > limit) {
      throw new Error(
        "Resolved review context exceeds the Check Run output limit.",
      );
    }
    for (const job of jobs) {
      if (this.isExcluded(job, names)) {
        continue;
      }
      const label = this.text(job.name);
      const name = job.html_url ? `[${label}](${job.html_url})` : label;
      let stepCell = "";
      if (job.status === "in_progress") {
        const activeStep = job.steps?.find(
          (step) => step.status === "in_progress",
        )?.name;
        stepCell = activeStep === undefined ? "" : this.text(activeStep);
      } else if (job.conclusion === "failure") {
        stepCell = this.failedStepNames(job)
          .map((stepName) => this.text(stepName))
          .join(", ");
      }
      const row = `| ${name} | ${job.conclusion ?? job.status} | ${this.elapsed(job, now)} | ${stepCell} |`;
      if (length + row.length + 1 + truncated.length > limit) {
        return rows.join("\n") + truncated;
      }
      rows.push(row);
      length += row.length + 1;
    }
    return rows.join("\n");
  }

  private text(value: string): string {
    return value
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replace(/[\r\n]+/gu, " ")
      .replace(/[\\`*_[\]()|]/gu, "\\$&");
  }

  private elapsed(job: WorkflowJob, now: number): string {
    const start = Date.parse(job.started_at);
    const end = job.completed_at
      ? Date.parse(job.completed_at)
      : job.status === "completed"
        ? Number.NaN
        : now;
    if (!Number.isFinite(start) || !Number.isFinite(end))
      return "not available";
    const seconds = Math.max(0, Math.floor((end - start) / 1_000));
    const hours = Math.floor(seconds / 3_600);
    const minutes = Math.floor((seconds % 3_600) / 60);
    return [
      ...(hours > 0 ? [`${hours}h`] : []),
      ...(minutes > 0 ? [`${minutes}m`] : []),
      `${seconds % 60}s`,
    ].join(" ");
  }

  private client(token: string, signal?: AbortSignal): Octokit {
    if (token === "" || /\s/u.test(token)) {
      throw new Error("A non-empty GitHub token is required.");
    }
    const base = new URL(this.options.apiBaseUrl ?? "https://api.github.com");
    const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(
      base.hostname,
    );
    if (
      (base.protocol !== "https:" &&
        !(base.protocol === "http:" && loopback)) ||
      base.username !== "" ||
      base.password !== "" ||
      base.search !== "" ||
      base.hash !== ""
    ) {
      throw new Error("GitHub API URL must be HTTPS or loopback HTTP.");
    }
    return new Octokit({
      auth: token,
      baseUrl: base.href.replace(/\/+$/u, ""),
      userAgent: "Soulike-ai-review-workflow",
      request: {
        redirect: "error",
        ...(signal === undefined ? {} : { signal }),
      },
      log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    });
  }

  private httpStatus(error: unknown): number | undefined {
    return typeof error === "object" &&
      error !== null &&
      "response" in error &&
      error.response !== undefined &&
      "status" in error &&
      typeof error.status === "number"
      ? error.status
      : undefined;
  }

  private parseRepository(value: string): { owner: string; repo: string } {
    const match = /^([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+)$/u.exec(value);
    const owner = match?.[1];
    const repo = match?.[2];
    if (!owner || !repo || repo === "." || repo === "..") {
      throw new Error("Repository must be a GitHub owner/repo slug.");
    }
    return { owner, repo };
  }

  private positiveInteger(value: string | number, label: string): number {
    const number = Number(value);
    if (
      !/^[1-9][0-9]*$/u.test(String(value)) ||
      !Number.isSafeInteger(number)
    ) {
      throw new Error(`${label} must be a positive safe integer.`);
    }
    return number;
  }
}
