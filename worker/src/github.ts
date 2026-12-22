import { createPrivateKey } from "node:crypto";
import { Octokit } from "@octokit/rest";
import { SignJWT, importPKCS8 } from "jose";

export const WORKER_USER_AGENT = "Soulike-ai-review-workflow";

export class GitHubError extends Error {
  readonly status: number;
  readonly operation: string;

  constructor(status: number, operation: string) {
    super(`${operation}: GitHub returned ${status}`);
    this.status = status;
    this.operation = operation;
  }
}

const CENTRAL_OWNER = "Soulike";
const CENTRAL_REPOSITORY = "ai-review-workflow";
const CENTRAL_WORKFLOW = "app-review.yml";
const CENTRAL_REF = "main";
const CENTRAL_WORKFLOW_URL = `https://github.com/${CENTRAL_OWNER}/${CENTRAL_REPOSITORY}/actions/workflows/${CENTRAL_WORKFLOW}`;

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
}

function httpStatus(error: unknown): number | undefined {
  return typeof error === "object" &&
    error !== null &&
    "status" in error &&
    typeof error.status === "number"
    ? error.status
    : undefined;
}

async function appJwt(appId: string, pem: string): Promise<string> {
  if (!appId || !pem) throw new Error("GitHub App credentials are missing");
  const pkcs8 = createPrivateKey(pem.replaceAll("\\n", "\n").trim()).export({
    type: "pkcs8",
    format: "pem",
  });
  const key = await importPKCS8(String(pkcs8), "RS256");
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({})
    .setProtectedHeader({ alg: "RS256", typ: "JWT" })
    .setIssuer(appId)
    .setIssuedAt(now - 60)
    .setExpirationTime(now + 540)
    .sign(key);
}

export interface Repository {
  id: number | undefined;
  owner: string;
  name: string;
  fullName: string;
}

export function repository(value: unknown): Repository | undefined {
  if (!record(value) || value.private !== false) return undefined;
  const owner = value.owner;
  const ownerName = record(owner) ? text(owner.login) : undefined;
  const name = text(value.name);
  if (ownerName && name)
    return {
      id: number(value.id),
      owner: ownerName,
      name,
      fullName: `${ownerName}/${name}`,
    };
  const fullName = text(value.full_name);
  if (fullName) {
    const parts = fullName.split("/");
    const [ownerPart, namePart] = parts;
    if (parts.length === 2 && ownerPart && namePart)
      return {
        id: number(value.id),
        owner: ownerPart,
        name: namePart,
        fullName,
      };
  }
  return undefined;
}

export interface PullRequest {
  number: number;
  base: string;
  head: string;
  state: string;
  draft: boolean;
  merged: boolean;
}

export function pullRequest(
  value: unknown,
  defaultState?: "open",
): PullRequest | undefined {
  if (!record(value)) return undefined;
  const prNumber = number(value.number);
  const base = value.base;
  const head = value.head;
  const baseSha = record(base) ? text(base.sha) : undefined;
  const headSha = record(head) ? text(head.sha) : undefined;
  const state = text(value.state) ?? defaultState;
  if (prNumber === undefined || !baseSha || !headSha || !state)
    return undefined;
  return {
    number: prNumber,
    base: baseSha,
    head: headSha,
    state,
    draft: value.draft === true,
    merged:
      value.merged === true ||
      (value.merged_at !== null && value.merged_at !== undefined),
  };
}

export function pullRequestNumber(value: unknown): number | undefined {
  return record(value) ? number(value.number) : undefined;
}

export function isBot(value: unknown): boolean {
  if (!record(value)) return false;
  const login = text(value.login);
  return value.type === "Bot" || login?.endsWith("[bot]") === true;
}

export function ownedByApp(
  value: unknown,
  appId: string,
  slug: string,
): boolean {
  if (!record(value)) return false;
  const id = value.id;
  const name = text(value.slug);
  if (id !== undefined && String(id) !== appId) return false;
  if (name && name !== slug) return false;
  return name === slug || (id !== undefined && String(id) === appId);
}

export interface CheckRun {
  id: number;
  name: string | undefined;
  status: string | undefined;
  app: unknown;
  externalId: string | undefined;
  pullRequests: number[];
}

export function checkRunOwner(repo: Repository, pr: number): string {
  return `ai-review:${repo.fullName.toLowerCase()}#${pr}`;
}

export function checkRunPullRequest(
  repo: Repository,
  value: unknown,
): number | null | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") return null;
  const prefix = `ai-review:${repo.fullName.toLowerCase()}#`;
  if (!value.toLowerCase().startsWith(prefix)) return null;
  const suffix = value.slice(prefix.length);
  if (!/^[1-9][0-9]*$/u.test(suffix)) return null;
  return number(Number(suffix)) ?? null;
}

function checkRun(value: unknown): CheckRun | undefined {
  if (!record(value)) return undefined;
  const id = number(value.id);
  if (id === undefined) return undefined;
  const suite = value.check_suite;
  return {
    id,
    name: text(value.name),
    status: text(value.status),
    app: value.app ?? (record(suite) ? suite.app : undefined),
    externalId: text(value.external_id),
    pullRequests: Array.isArray(value.pull_requests)
      ? value.pull_requests
          .map(pullRequestNumber)
          .filter((entry): entry is number => entry !== undefined)
      : [],
  };
}

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") end--;
  return value.slice(0, end);
}

const silentLog = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

export class GitHub {
  private appToken: Promise<string> | undefined;
  private readonly base: string;
  private readonly appId: string;
  private readonly privateKey: string;

  constructor(base: string, appId: string, privateKey: string) {
    this.base = trimTrailingSlashes(base);
    this.appId = appId;
    this.privateKey = privateKey;
  }

  private client(token: string): Octokit {
    const octokit = new Octokit({
      auth: token,
      baseUrl: this.base,
      userAgent: WORKER_USER_AGENT,
      request: { redirect: "error" },
      log: silentLog,
    });
    octokit.hook.error("request", (error, options) => {
      const status = httpStatus(error);
      if (status !== undefined) {
        const path = options.url.startsWith(this.base)
          ? options.url.slice(this.base.length)
          : options.url;
        throw new GitHubError(status, `${options.method} ${path}`);
      }
      throw error;
    });
    return octokit;
  }

  private async jwt(): Promise<string> {
    this.appToken ??= appJwt(this.appId, this.privateKey);
    return this.appToken;
  }

  private async installationToken(
    installation: number,
    repo: string,
    permissions: Record<string, "read" | "write">,
  ): Promise<string> {
    const { data } = await this.client(
      await this.jwt(),
    ).rest.apps.createInstallationAccessToken({
      installation_id: installation,
      repositories: [repo],
      permissions,
    });
    if (typeof data.token === "string" && data.token) return data.token;
    throw new Error("GitHub returned no installation token");
  }

  async consumerToken(installation: number, repo: Repository): Promise<string> {
    return this.installationToken(installation, repo.name, {
      checks: "write",
      metadata: "read",
      pull_requests: "read",
    });
  }

  async centralToken(): Promise<string> {
    const { data } = await this.client(
      await this.jwt(),
    ).rest.apps.getRepoInstallation({
      owner: CENTRAL_OWNER,
      repo: CENTRAL_REPOSITORY,
    });
    const id = number(data.id);
    if (id === undefined)
      throw new Error("GitHub returned no central App installation");
    return this.installationToken(id, CENTRAL_REPOSITORY, {
      actions: "write",
    });
  }

  async permission(
    repo: Repository,
    token: string,
    actor: string,
  ): Promise<string | undefined> {
    try {
      const { data } = await this.client(
        token,
      ).rest.repos.getCollaboratorPermissionLevel({
        owner: repo.owner,
        repo: repo.name,
        username: actor,
      });
      return text(data.permission);
    } catch (error: unknown) {
      if (error instanceof GitHubError && error.status === 404)
        return undefined;
      throw error;
    }
  }

  async pullRequest(
    repo: Repository,
    token: string,
    prNumber: number,
  ): Promise<PullRequest | undefined> {
    const { data } = await this.client(token).rest.pulls.get({
      owner: repo.owner,
      repo: repo.name,
      pull_number: prNumber,
    });
    return pullRequest(data);
  }

  async pullsForCommit(
    repo: Repository,
    token: string,
    sha: string,
  ): Promise<number[]> {
    const { data } = await this.client(
      token,
    ).rest.repos.listPullRequestsAssociatedWithCommit({
      owner: repo.owner,
      repo: repo.name,
      commit_sha: sha,
    });
    if (!Array.isArray(data))
      throw new Error("GitHub returned invalid pull requests");
    return data
      .map(pullRequestNumber)
      .filter((value): value is number => value !== undefined);
  }

  async checkRuns(
    repo: Repository,
    token: string,
    sha: string,
  ): Promise<CheckRun[]> {
    const octokit = this.client(token);
    const items = await octokit.paginate(octokit.rest.checks.listForRef, {
      owner: repo.owner,
      repo: repo.name,
      ref: sha,
      check_name: "AI Review",
      filter: "all",
      per_page: 100,
    });
    return items
      .map(checkRun)
      .filter((run): run is CheckRun => run !== undefined);
  }

  async createCheck(
    repo: Repository,
    token: string,
    pr: PullRequest,
    draft = false,
  ): Promise<number> {
    const { data } = await this.client(token).rest.checks.create({
      owner: repo.owner,
      repo: repo.name,
      name: "AI Review",
      head_sha: pr.head,
      external_id: checkRunOwner(repo, pr.number),
      ...(draft
        ? {
            status: "completed" as const,
            conclusion: "cancelled" as const,
            output: {
              title: "Draft pull request",
              summary:
                "AI review is skipped for draft pull requests. Mark the pull request ready for review to run it.",
            },
          }
        : {
            status: "in_progress" as const,
            details_url: CENTRAL_WORKFLOW_URL,
            output: {
              title: "AI Review: queued",
              summary: `Preparing to dispatch the central AI review.\n\n[Open central workflow runs](${CENTRAL_WORKFLOW_URL})`,
            },
          }),
    });
    const id = number(data.id);
    if (id !== undefined) return id;
    throw new Error("GitHub returned no Check Run ID");
  }

  async updateCheck(
    repo: Repository,
    token: string,
    id: number,
    conclusion: "cancelled" | "failure",
    title: string,
    summary: string,
  ): Promise<void> {
    await this.client(token).rest.checks.update({
      owner: repo.owner,
      repo: repo.name,
      check_run_id: id,
      status: "completed",
      conclusion,
      output: { title, summary },
    });
  }

  async dispatch(
    token: string,
    repo: Repository,
    pr: PullRequest,
    check: number,
    forceFull: boolean,
  ): Promise<void> {
    await this.client(token).rest.actions.createWorkflowDispatch({
      owner: CENTRAL_OWNER,
      repo: CENTRAL_REPOSITORY,
      workflow_id: CENTRAL_WORKFLOW,
      ref: CENTRAL_REF,
      inputs: {
        repo: repo.fullName,
        pr_number: String(pr.number),
        base_sha: pr.base,
        head_sha: pr.head,
        check_run_id: String(check),
        force_full: String(forceFull),
      },
    });
  }

  async cancelDispatches(token: string, checks: number[]): Promise<void> {
    if (checks.length === 0) return;
    const expected = new Set(checks.map((id) => `(${id})`));
    const octokit = this.client(token);
    const runIds = new Set<number>();
    for (const status of [
      "queued",
      "in_progress",
      "waiting",
      "pending",
      "requested",
    ] as const) {
      const runs = await octokit.paginate(
        octokit.rest.actions.listWorkflowRuns,
        {
          owner: CENTRAL_OWNER,
          repo: CENTRAL_REPOSITORY,
          workflow_id: CENTRAL_WORKFLOW,
          event: "workflow_dispatch",
          status,
          per_page: 100,
        },
      );
      for (const run of runs) {
        const id = number(run.id);
        const title = text(run.display_title);
        if (
          id === undefined ||
          title === undefined ||
          run.status !== status ||
          !title.startsWith("AI Review ") ||
          ![...expected].some((suffix) => title.endsWith(suffix))
        )
          continue;
        runIds.add(id);
      }
    }
    for (const id of runIds) {
      try {
        await octokit.rest.actions.cancelWorkflowRun({
          owner: CENTRAL_OWNER,
          repo: CENTRAL_REPOSITORY,
          run_id: id,
        });
      } catch (error: unknown) {
        if (!(error instanceof GitHubError && error.status === 409))
          throw error;
      }
    }
  }
}
