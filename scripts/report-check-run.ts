import { parseCheckRunCli, reportCheckRun } from "./lib/check-run-outcome.ts";
import {
  CheckRunProgress,
  type FinalProgress,
} from "./lib/check-run-progress.ts";

const help = `Usage: node scripts/report-check-run.ts [options]

Update an existing AI Review Check Run on the consumer repository.

  --repo OWNER/REPO       AI_REVIEW_REPOSITORY (or AI_REVIEW_REPO)
  --check-run-id ID       AI_REVIEW_CHECK_RUN_ID; positive existing ID
  --state STATE           AI_REVIEW_STATE: ready, stale, disabled, error, cancelled
  --verdict VERDICT       AI_REVIEW_VERDICT: approved or needs-change (ready)
  --error CODE|TEXT       AI_REVIEW_ERROR: #64 error (safe details only for invalid-config)
  --error-code CODE       AI_REVIEW_ERROR_CODE: #64 stable error code, if available
  --error-field FIELD     AI_REVIEW_ERROR_FIELD: configuration field diagnostic
  --reason REASON         AI_REVIEW_STALE_REASON: draft, closed, merged, head-mismatch
  --mode MODE             AI_REVIEW_MODE: incremental or full
  --force-full BOOL       AI_REVIEW_FORCE_FULL: true/false; alternative to --mode
  --model MODEL           AI_REVIEW_MODEL; optional when unavailable
  --details-url URL       AI_REVIEW_DETAILS_URL; public github.com Actions run URL
  --api-url URL           GITHUB_API_URL; defaults to https://api.github.com
  --token TOKEN           AI_REVIEW_TOKEN (preferred; also AI_REVIEW_INSTALLATION_TOKEN,
                          GITHUB_TOKEN, GH_TOKEN); scoped installation token
  -h, --help              Show this help.

Failure codes: invalid-config, engine, dispatch, missing-search-secret,
github-api-error, invalid-input.
If state is omitted, a verdict implies ready and an error implies error.
Details may also come from GITHUB_RUN_URL or GITHUB_SERVER_URL + GITHUB_REPOSITORY
+ GITHUB_RUN_ID. Invalid input or GitHub API write failure exits nonzero.
AI_REVIEW_PROGRESS_ENABLED=true adds optional final job timings and failed job/step
names using GH_TOKEN, GITHUB_RUN_ATTEMPT, AI_REVIEW_PROGRESS_JOB, and
AI_REVIEW_REPORT_JOB.
`;

try {
  const options = parseCheckRunCli(process.argv.slice(2), process.env);
  if (options === "help") {
    console.log(help);
  } else {
    let progress: FinalProgress | undefined;
    if (process.env.AI_REVIEW_PROGRESS_ENABLED === "true") {
      try {
        progress = await CheckRunProgress.fromEnvironment(process.env).finish();
      } catch {
        console.warn(
          "::warning::Could not initialize optional review progress; verify its workflow job references and run configuration. Publishing the terminal outcome without timing details.",
        );
      }
    }
    const outcome =
      options.outcome.state === "error" &&
      progress !== undefined &&
      progress.failedJobs.length > 0
        ? { ...options.outcome, failedJobs: progress.failedJobs }
        : options.outcome;
    const update = await reportCheckRun({
      ...options,
      outcome,
      ...(progress === undefined ? {} : { jobTimings: progress.table }),
    });
    console.log(
      `Updated AI Review Check Run ${options.checkRunId}: ${update.conclusion}.`,
    );
  }
} catch (error) {
  console.error(
    `report-check-run: ${error instanceof Error ? error.message : "unknown failure"}`,
  );
  process.exitCode = 1;
}
