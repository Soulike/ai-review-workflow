import { verify } from "@octokit/webhooks-methods";
import {
  GitHub,
  GitHubError,
  checkRunPullRequest,
  isBot,
  ownedByApp,
  pullRequest,
  pullRequestNumber,
  record,
  repository,
} from "./github.ts";
import type { PullRequest, Repository } from "./github.ts";

export interface Env {
  GITHUB_APP_ID: string;
  GITHUB_APP_PRIVATE_KEY: string;
  GITHUB_WEBHOOK_SECRET: string;
  AI_REVIEW_APP_SLUG: string;
  GITHUB_API_BASE_URL?: string;
  GITHUB_API_URL?: string;
}

function response(status: number, message: string): Response {
  return new Response(message, { status });
}

function installation(value: unknown): number | undefined {
  if (
    !record(value) ||
    typeof value.id !== "number" ||
    !Number.isSafeInteger(value.id) ||
    value.id <= 0
  )
    return undefined;
  return value.id;
}

function actor(value: unknown): string | undefined {
  if (!record(value) || typeof value.login !== "string" || !value.login)
    return undefined;
  return value.login;
}

function pullCandidates(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return value
    .map(pullRequestNumber)
    .filter((entry): entry is number => entry !== undefined);
}

async function cancellableCheckIds(
  api: GitHub,
  repo: Repository,
  token: string,
  shas: string[],
  env: Env,
  pr: number,
): Promise<number[]> {
  const ids = new Set<number>();
  const legacyOwners = new Map<string, number[]>();
  for (const sha of new Set(shas)) {
    for (const run of await api.checkRuns(repo, token, sha)) {
      if (
        run.name !== "AI Review" ||
        (run.status !== "queued" && run.status !== "in_progress") ||
        !ownedByApp(run.app, env.GITHUB_APP_ID, env.AI_REVIEW_APP_SLUG) ||
        ids.has(run.id)
      )
        continue;
      const owner = checkRunPullRequest(repo, run.externalId);
      if (owner === null || (owner !== undefined && owner !== pr)) continue;
      if (owner === undefined) {
        let candidates = run.pullRequests;
        if (candidates.length === 0) {
          candidates =
            legacyOwners.get(sha) ??
            (await api.pullsForCommit(repo, token, sha));
          legacyOwners.set(sha, candidates);
        }
        if (candidates.length !== 1 || candidates[0] !== pr) continue;
      }
      ids.add(run.id);
    }
  }
  return [...ids];
}

async function cancelSuperseded(
  api: GitHub,
  repo: Repository,
  token: string,
  shas: string[],
  env: Env,
  pr: number,
): Promise<void> {
  const ids = await cancellableCheckIds(api, repo, token, shas, env, pr);
  if (ids.length === 0) return;
  // Cancel central Actions runs before marking Check Runs completed so a
  // transient central-token or Actions cancellation failure stays discoverable
  // on webhook redelivery.
  await api.cancelDispatches(await api.centralToken(), ids);
  for (const id of ids) {
    await api.updateCheck(
      repo,
      token,
      id,
      "cancelled",
      "Superseded AI review",
      "A newer pull-request event superseded this review. Wait for the latest commit's AI Review Check Run, or mark the pull request ready for review.",
    );
  }
}

async function startReview(
  api: GitHub,
  repo: Repository,
  token: string,
  pr: PullRequest,
  forceFull: boolean,
  env: Env,
  alreadyCancelled = false,
): Promise<Response> {
  if (!alreadyCancelled) {
    await cancelSuperseded(api, repo, token, [pr.head], env, pr.number);
  }
  const check = await api.createCheck(repo, token, pr);
  try {
    const centralToken = await api.centralToken();
    await api.dispatch(centralToken, repo, pr, check, forceFull);
  } catch (error: unknown) {
    try {
      await api.updateCheck(
        repo,
        token,
        check,
        "failure",
        "AI review dispatch failed",
        "The AI review could not be dispatched. Click Re-run on this Check Run or comment /review to retry.",
      );
    } catch (reconciliation: unknown) {
      console.error(
        "AI Review dispatch and Check Run reconciliation failed",
        error instanceof GitHubError ? error.status : "unknown",
        reconciliation instanceof GitHubError
          ? reconciliation.status
          : "unknown",
      );
      return response(502, "Dispatch and Check Run reconciliation failed");
    }
    return response(502, "AI review dispatch failed; Check Run marked failure");
  }
  return response(200, "Review dispatched");
}

async function handle(
  name: string,
  action: string,
  payload: Record<string, unknown>,
  env: Env,
  api: GitHub,
): Promise<Response> {
  const repo = repository(payload.repository);
  if (!repo) return response(403, "Public consumer repository required");
  if (name === "pull_request") {
    if (
      ![
        "opened",
        "reopened",
        "ready_for_review",
        "synchronize",
        "converted_to_draft",
      ].includes(action)
    )
      return response(200, "Ignored");
  } else if (name === "check_run") {
    if (action !== "rerequested") return response(200, "Ignored");
    const check = payload.check_run;
    if (!record(check) || check.name !== "AI Review")
      return response(200, "Ignored");
    const suite = check.check_suite;
    const app = check.app ?? (record(suite) ? suite.app : undefined);
    if (!ownedByApp(app, env.GITHUB_APP_ID, env.AI_REVIEW_APP_SLUG))
      return response(200, "Ignored");
  } else if (name === "issue_comment") {
    if (
      action !== "created" ||
      !record(payload.issue) ||
      !record(payload.issue.pull_request) ||
      !record(payload.comment) ||
      isBot(payload.comment.user) ||
      isBot(payload.sender)
    )
      return response(200, "Ignored");
    if (
      payload.issue.state === "closed" ||
      (payload.issue.pull_request.merged_at !== null &&
        payload.issue.pull_request.merged_at !== undefined)
    )
      return response(200, "Ignored");
    if (typeof payload.comment.body !== "string")
      return response(400, "Invalid comment");
    const body = payload.comment.body.trim();
    if (body !== "/review" && body !== "/review full")
      return response(200, "Ignored");
  } else return response(200, "Ignored");

  const installationId = installation(payload.installation);
  const triggeringActor = actor(payload.sender);
  if (installationId === undefined || !triggeringActor)
    return response(400, "Invalid webhook sender or installation");
  const token = await api.consumerToken(installationId, repo);
  const permission = await api.permission(repo, token, triggeringActor);
  const authorized =
    permission === "admin" ||
    permission === "maintain" ||
    permission === "write";

  if (name === "pull_request") {
    const pr = pullRequest(payload.pull_request, "open");
    if (!pr) return response(400, "Invalid pull request");
    if (pr.state !== "open" || pr.merged) return response(200, "Ignored");
    const reconcile =
      action === "synchronize" || action === "converted_to_draft" || pr.draft;
    if (reconcile) {
      const shas = [pr.head];
      if (
        typeof payload.before === "string" &&
        payload.before &&
        payload.before !== "0".repeat(40)
      )
        shas.push(payload.before);
      if (
        typeof payload.after === "string" &&
        payload.after &&
        payload.after !== "0".repeat(40)
      )
        shas.push(payload.after);
      await cancelSuperseded(api, repo, token, shas, env, pr.number);
    }
    if (pr.draft || action === "converted_to_draft") {
      await api.createCheck(repo, token, pr, true);
      if (!authorized) return response(403, "Collaborator permission required");
      return response(200, "Draft review skipped");
    }
    if (!authorized) return response(403, "Collaborator permission required");
    return await startReview(api, repo, token, pr, false, env, reconcile);
  }

  if (!authorized) return response(403, "Collaborator permission required");
  if (name === "issue_comment") {
    const number = pullRequestNumber(payload.issue);
    if (number === undefined)
      return response(400, "Invalid pull request number");
    const pr = await api.pullRequest(repo, token, number);
    if (!pr || pr.state !== "open" || pr.draft || pr.merged)
      return response(200, "Ignored");
    const comment = payload.comment;
    return await startReview(
      api,
      repo,
      token,
      pr,
      record(comment) &&
        typeof comment.body === "string" &&
        comment.body.trim() === "/review full",
      env,
    );
  }

  const check = payload.check_run;
  if (!record(check)) return response(400, "Invalid check run");
  const suite = check.check_suite;
  const owner = checkRunPullRequest(repo, check.external_id);
  if (owner === null) return response(200, "Ignored");
  let candidates =
    owner === undefined
      ? [
          ...pullCandidates(check.pull_requests),
          ...pullCandidates(record(suite) ? suite.pull_requests : undefined),
        ]
      : [owner];
  candidates = [...new Set(candidates)];
  if (
    owner === undefined &&
    candidates.length === 0 &&
    typeof check.head_sha === "string" &&
    check.head_sha
  )
    candidates.push(...(await api.pullsForCommit(repo, token, check.head_sha)));
  candidates = [...new Set(candidates)];
  if (candidates.length !== 1 || candidates[0] === undefined)
    return response(200, "Ignored");
  const pr = await api.pullRequest(repo, token, candidates[0]);
  if (
    pr &&
    pr.state === "open" &&
    !pr.draft &&
    !pr.merged &&
    typeof check.head_sha === "string" &&
    check.head_sha === pr.head
  )
    return await startReview(api, repo, token, pr, false, env);
  return response(200, "Ignored");
}

async function verifiedBody(
  request: Request,
  secret: string,
): Promise<string | undefined> {
  const signature = request.headers.get("x-hub-signature-256");
  if (!secret || !signature || !/^sha256=[0-9a-f]{64}$/iu.test(signature))
    return undefined;
  const bytes = new Uint8Array(await request.arrayBuffer());
  let body: string;
  try {
    body = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
  if (!body) return undefined;
  try {
    return (await verify(secret, body, signature)) ? body : undefined;
  } catch {
    return undefined;
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method !== "POST") return response(405, "Method not allowed");
    let body: string | undefined;
    try {
      body = await verifiedBody(request, env.GITHUB_WEBHOOK_SECRET);
    } catch {
      return response(400, "Invalid webhook body");
    }
    if (body === undefined) return response(400, "Invalid webhook signature");
    let payload: unknown;
    try {
      payload = JSON.parse(body);
    } catch {
      return response(400, "Invalid webhook payload");
    }
    if (!record(payload)) return response(400, "Invalid webhook payload");
    const name = request.headers.get("x-github-event");
    if (!name) return response(400, "Missing GitHub event");
    if (
      name === "ping" ||
      name === "installation" ||
      name === "installation_repositories"
    )
      return response(200, "Ignored");
    if (!record(payload.repository) || payload.repository.private !== false)
      return response(403, "Public consumer repository required");
    if (typeof payload.action !== "string")
      return response(400, "Missing GitHub action");
    if (!env.AI_REVIEW_APP_SLUG || !env.GITHUB_APP_ID)
      return response(503, "GitHub App configuration missing");
    try {
      return await handle(
        name,
        typeof payload.action === "string" ? payload.action : "",
        payload,
        env,
        new GitHub(
          env.GITHUB_API_BASE_URL ??
            env.GITHUB_API_URL ??
            "https://api.github.com",
          env.GITHUB_APP_ID,
          env.GITHUB_APP_PRIVATE_KEY,
        ),
      );
    } catch (error: unknown) {
      if (error instanceof GitHubError)
        console.error("GitHub API failure", error.status, error.operation);
      else console.error("AI Review webhook failed");
      return response(502, "GitHub operation failed");
    }
  },
};
