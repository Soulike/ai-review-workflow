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

function base64url(value: Uint8Array<ArrayBuffer>): string {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function decodeBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function derLength(length: number): number[] {
  if (length < 128) return [length];
  const bytes = [];
  while (length > 0) {
    bytes.unshift(length & 255);
    length = Math.floor(length / 256);
  }
  return [128 | bytes.length, ...bytes];
}

function der(tag: number, ...parts: number[][]): number[] {
  const content = parts.flat();
  return [tag, ...derLength(content.length), ...content];
}

function privateKey(pem: string): Uint8Array<ArrayBuffer> {
  const normalized = pem.replaceAll("\\n", "\n").trim();
  const match =
    /-----BEGIN (RSA )?PRIVATE KEY-----([\s\S]+?)-----END (RSA )?PRIVATE KEY-----/.exec(
      normalized,
    );
  if (!match || match[1] !== match[3] || match[2] === undefined)
    throw new Error("Invalid GitHub App private key");
  const key = decodeBase64(match[2].replace(/\s/g, ""));
  if (match[1] === undefined) return key;
  // PKCS#1 RSA keys need the PKCS#8 algorithm identifier for WebCrypto import.
  return Uint8Array.from(
    der(
      0x30,
      [0x02, 0x01, 0x00],
      der(
        0x30,
        [0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01],
        [0x05, 0x00],
      ),
      der(0x04, [...key]),
    ),
  );
}

async function appJwt(appId: string, pem: string): Promise<string> {
  if (!appId || !pem) throw new Error("GitHub App credentials are missing");
  const key = await crypto.subtle.importKey(
    "pkcs8",
    privateKey(pem),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(
    new TextEncoder().encode(JSON.stringify({ alg: "RS256", typ: "JWT" })),
  );
  const payload = base64url(
    new TextEncoder().encode(
      JSON.stringify({ iat: now - 60, exp: now + 540, iss: appId }),
    ),
  );
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(`${header}.${payload}`),
  );
  return `${header}.${payload}.${base64url(new Uint8Array(signature))}`;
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

export class GitHub {
  private appToken: Promise<string> | undefined;
  private readonly base: string;
  private readonly appId: string;
  private readonly privateKey: string;

  constructor(base: string, appId: string, privateKey: string) {
    this.base = base;
    this.appId = appId;
    this.privateKey = privateKey;
  }

  private async request(
    path: string,
    token: string,
    method = "GET",
    body?: unknown,
  ): Promise<unknown> {
    const result = await fetch(`${this.base.replace(/\/$/, "")}${path}`, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "error",
    });
    if (!result.ok) {
      await result.text();
      throw new GitHubError(result.status, `${method} ${path}`);
    }
    if (result.status === 204) {
      await result.text();
      return undefined;
    }
    return result.json();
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
    const data = await this.request(
      `/app/installations/${installation}/access_tokens`,
      await this.jwt(),
      "POST",
      { repositories: [repo], permissions },
    );
    if (record(data) && typeof data.token === "string" && data.token)
      return data.token;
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
    const data = await this.request(
      `/repos/${CENTRAL_OWNER}/${CENTRAL_REPOSITORY}/installation`,
      await this.jwt(),
    );
    const id = record(data) ? number(data.id) : undefined;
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
      const data = await this.request(
        `/repos/${repo.owner}/${repo.name}/collaborators/${encodeURIComponent(actor)}/permission`,
        token,
      );
      return record(data) ? text(data.permission) : undefined;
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
    const data = await this.request(
      `/repos/${repo.owner}/${repo.name}/pulls/${prNumber}`,
      token,
    );
    return pullRequest(data);
  }

  async pullsForCommit(
    repo: Repository,
    token: string,
    sha: string,
  ): Promise<number[]> {
    const data = await this.request(
      `/repos/${repo.owner}/${repo.name}/commits/${encodeURIComponent(sha)}/pulls`,
      token,
    );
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
    const runs: CheckRun[] = [];
    for (let page = 1; ; page++) {
      const data = await this.request(
        `/repos/${repo.owner}/${repo.name}/commits/${encodeURIComponent(sha)}/check-runs?check_name=AI%20Review&filter=all&per_page=100&page=${page}`,
        token,
      );
      if (!record(data) || !Array.isArray(data.check_runs))
        throw new Error("GitHub returned invalid check runs");
      for (const value of data.check_runs) {
        const run = checkRun(value);
        if (run) runs.push(run);
      }
      if (
        data.check_runs.length < 100 ||
        (typeof data.total_count === "number" &&
          runs.length >= data.total_count)
      )
        return runs;
    }
  }

  async createCheck(
    repo: Repository,
    token: string,
    pr: PullRequest,
    draft = false,
  ): Promise<number> {
    const data = await this.request(
      `/repos/${repo.owner}/${repo.name}/check-runs`,
      token,
      "POST",
      {
        name: "AI Review",
        head_sha: pr.head,
        external_id: checkRunOwner(repo, pr.number),
        ...(draft
          ? {
              status: "completed",
              conclusion: "cancelled",
              output: {
                title: "Draft pull request",
                summary:
                  "AI review is skipped for draft pull requests. Mark the pull request ready for review to run it.",
              },
            }
          : { status: "in_progress" }),
      },
    );
    const id = record(data) ? number(data.id) : undefined;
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
    await this.request(
      `/repos/${repo.owner}/${repo.name}/check-runs/${id}`,
      token,
      "PATCH",
      {
        status: "completed",
        conclusion,
        output: { title, summary },
      },
    );
  }

  async dispatch(
    token: string,
    repo: Repository,
    pr: PullRequest,
    check: number,
    forceFull: boolean,
  ): Promise<void> {
    await this.request(
      `/repos/${CENTRAL_OWNER}/${CENTRAL_REPOSITORY}/actions/workflows/${CENTRAL_WORKFLOW}/dispatches`,
      token,
      "POST",
      {
        ref: CENTRAL_REF,
        inputs: {
          repo: repo.fullName,
          pr_number: String(pr.number),
          base_sha: pr.base,
          head_sha: pr.head,
          check_run_id: String(check),
          force_full: String(forceFull),
        },
      },
    );
  }

  async cancelDispatches(token: string, checks: number[]): Promise<void> {
    if (checks.length === 0) return;
    const expected = new Set(checks.map((id) => `(${id})`));
    const cancelled = new Set<number>();
    for (const status of [
      "queued",
      "in_progress",
      "waiting",
      "pending",
      "requested",
    ]) {
      for (let page = 1; ; page++) {
        const data = await this.request(
          `/repos/${CENTRAL_OWNER}/${CENTRAL_REPOSITORY}/actions/workflows/${CENTRAL_WORKFLOW}/runs?event=workflow_dispatch&status=${status}&per_page=100&page=${page}`,
          token,
        );
        if (!record(data) || !Array.isArray(data.workflow_runs))
          throw new Error("GitHub returned invalid workflow runs");
        for (const run of data.workflow_runs) {
          if (!record(run)) continue;
          const id = number(run.id);
          const title = text(run.display_title);
          if (
            id === undefined ||
            title === undefined ||
            run.status !== status ||
            cancelled.has(id) ||
            !title.startsWith("AI Review ") ||
            ![...expected].some((suffix) => title.endsWith(suffix))
          )
            continue;
          try {
            await this.request(
              `/repos/${CENTRAL_OWNER}/${CENTRAL_REPOSITORY}/actions/runs/${id}/cancel`,
              token,
              "POST",
            );
          } catch (error: unknown) {
            if (!(error instanceof GitHubError && error.status === 409))
              throw error;
          }
          cancelled.add(id);
        }
        if (data.workflow_runs.length < 100) break;
      }
    }
  }
}
