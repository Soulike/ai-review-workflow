# Consumer setup

Connect a public **consumer repository** to `Soulike/ai-review-workflow` for
pull-request `COMMENT` reviews and a required **review gate**. The Private App
is the zero-boilerplate path; the legacy reusable workflow remains available
during migration. Copilot CLI runs on GitHub-hosted Linux runners on GitHub.com;
consumers need no local `pnpm` or `gh-aw` installation. GitHub Enterprise
Server and alternative provider credentials are outside this interface.

For canonical terms, see [the domain language](../GLOSSARY.md).

## Private GitHub App

### Install and require `AI Review`

1. The App is private to its owning account (`Soulike`). A public pilot
   **consumer repository** must be owned by that same account; private and
   internal repositories are not supported. The owner installs the App on both
   `Soulike/ai-review-workflow` (fixed central dispatch target) and the pilot
   repository. Open [the App installation list](https://github.com/settings/installations),
   configure the installation, select **Only select repositories**, and include
   the pilot and central repository. A consumer adds **no workflow file, no
   Actions secrets, no repository variables, and no `pull_request_target`
   event policy**.
2. The App triggers on `opened`, `reopened`, `ready_for_review`, `synchronize`,
   and `converted_to_draft`. It admits only triggering actors with `admin`,
   `maintain`, or `write` access on the consumer; an untrusted external actor
   cannot spend central inference quota. Drafts skip inference and receive a
   non-passing `cancelled` check; mark a PR ready to start review.
3. In the consumer, open **Settings → Rules → Rulesets** (or branch protection)
   and require the exact Check Run name **`AI Review`** for the protected
   branches. It is created on the PR head SHA by the App. Its initial
   **Details** link opens the central workflow's runs; live progress and the
   terminal report link to the specific public central Actions run. Do not require the legacy
   `<Caller Job Name> / AI review gate` for this path, or internal central
   engine job names. GitHub may require an initial run before a check can be
   selected; open a fresh ready PR first if needed.
4. Use a fresh ready pilot PR to confirm `AI Review` completes and the App
   publishes a non-binding `COMMENT` review. `approved` passes; `needs-change`
   fails while any open blocking finding remains. Human approval and separate
   candidate CI remain required by your own merge policy. The App never grants
   `contents: write` and cannot count as a human approval.

### Optional repository review configuration

Put optional settings in `.github/ai-review.yml` on the **pull-request base
revision** (usually the default branch). The App reads that exact `base_sha`;
changes proposed on `head` cannot weaken or disable their own review. Omit the
file for zero-config defaults. An empty file or a non-mapping root is invalid;
an empty mapping (`{}`) is valid. The [dispatch contract and loader](app-dispatch.md#repository-review-configuration-v1)
own validation; [the upstream defaults](../config/review-defaults.json) own
the model and effort defaults.

| Field                | Default / behavior                                                                                                              |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`            | `true`; `false` skips inference and reports `skipped` (neutral) for this PR. Branch rules may treat skipped checks differently. |
| `model`              | `gpt-6.1-sol` initially; non-empty string.                                                                                      |
| `reasoning_effort`   | `xhigh` initially; `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`.                                                  |
| `review_prompt_path` | Empty; base-relative `.md` or `.markdown` file with repository-wide review criteria.                                            |
| `checklists_path`    | Empty; base-relative directory for additive custom **review checklists**; `.` selects the root.                                 |
| `network_allowed`    | Empty; comma-separated string or array of strings, normalized to comma-separated domains/gh-aw ecosystems.                      |

```yaml
enabled: true
model: gpt-6.1-sol
reasoning_effort: xhigh
review_prompt_path: .github/review-prompt.md
checklists_path: .github/review-checklists
network_allowed:
  - example.com
```

Unknown or duplicate keys, malformed YAML, invalid types, unsupported effort,
absolute paths, backslashes, or paths escaping the root fail closed before
inference; the Check Run names the field and actionable failure. Prompt and
checklist existence/type and symlink containment are verified against the base
checkout before inference. The prompt is additive baseline guidance only; it
cannot override safety, publication, or verdict rules. Built-in checklists are
upstream-owned and cannot be disabled; consumer checklists are additive
`consumer:<id>` guides (see [checklist format](#configure-inputs-criteria-and-checklists)).
The `github` egress group and selected search backend are always available;
`network_allowed` adds to them. No configuration field changes execution or
credentials. After changing `base` settings, rerun or push to test the landed
configuration, not a proposed change to it.

DeepSeek is selected whenever its central secret is non-empty; Tavily is
selected only when DeepSeek is absent. This is configured-key selection, not
automatic failover after a DeepSeek API failure. If neither secret is present,
dispatch fails closed before inference.

### Follow review progress

Open **AI Review** in the PR's **Checks** tab to inspect its summary. The
initial queued summary confirms that dispatch is being prepared. Once central
preparation admits review, the summary refreshes about every 15 seconds with
the model, reasoning effort, search backend, UTC observation time, and raw
central jobs. Each row links to its job log and shows its status or conclusion,
elapsed time, and active step. The central run link provides the full log
without searching the central repository.

The timestamp reflects the progress observer, not an inference heartbeat.
If it stops changing or a step takes unexpectedly long, use the linked
central run to inspect its current state and progress-job warnings. Optional
progress failures do not decide whether `AI Review` passes. The terminal
summary keeps the actual verdict and next action, with a final timing table
when available. See [the progress and handoff contract](app-dispatch.md#check-run-progress-and-final-reporting)
for timeouts, permission separation, and cancellation limits.

### App recovery and reruns

- **`Re-run` on `AI Review`** or a standalone PR comment **`/review`**:
  same-head **incremental review** when prior memory and base/head ancestry
  qualify; otherwise a full review is automatic. Use after PR discussion or
  external checks change on the same commit. Native `Re-run` must be on the
  App-owned `AI Review` Check Run, not an internal central Actions job.
- **`/review full`**: standalone PR comment from a collaborator forces a full
  `merge-base..head` review and fresh memory on completion even when
  incremental review was eligible. Prior memory remains untouched if the run
  fails or is incomplete.
- **`needs-change`**: push fixes for a new head or rerun on the same head when
  discussion or a check resolves an open blocker. A passing candidate CI check
  alone does not change the AI verdict.
- **Draft, closed, merged, or superseded PR**: draft conversion cancels prior
  in-progress checks; a newer push cancels the superseded check and dispatches
  for the latest SHA. Wait for the latest head's check; do not treat an older
  completed check as the latest outcome. Mark drafts ready to resume.
- **`enabled: false`**: `skipped` is neutral; if branch rules require a passing
  result, keep `enabled: true` or explicitly adjust the ruleset under your
  policy. Re-enable on `base` and rerun.
- **Invalid config, dispatch, engine, threat-detection, memory, or publication
  failure**: inspect the Check Run summary and its linked Actions log. For
  invalid config, fix the exact field on `base`; for dispatch failure, rerun
  safely (no prior review was published); for untrusted memory, remove the
  reported untrusted comment; then rerun. Partial publication failures can
  recover through a full review. Do not manufacture a passing check.
- **Private repo or untrusted actor**: the Worker rejects private visibility
  fail-closed and never dispatches for an untrusted actor. A collaborator may
  use `Re-run` or `/review` after inspecting a public external PR. Ordinary
  comments, bot comments, comments on issues, edits/deletions, and closed or
  draft PR comments do not trigger reviews.

### Operator provisioning

The human owner runs the maintained [interactive wizard](../scripts/setup-app.ts):

```sh
pnpm setup:app
```

Run it from a checkout containing the Worker. Install dependencies first with
`pnpm install --frozen-lockfile --ignore-scripts`. It opens the exact GitHub
and Cloudflare surfaces in dependency order when run in an interactive
terminal; non-interactive runs print the URLs without launching a browser.
It captures secrets with hidden input and saves rerun state as JSON in ignored
`.cache/ai-review-provisioning/state.json` with mode `0600` on creation
(custom `SETUP_STATE_FILE` / `ENV_FILE` paths outside `.cache/` trigger an
explicit warning because they are not guaranteed to be git-ignored).
Central GitHub Actions secrets and variables are written via authenticated
`gh` when confirmed.

If installed, `cf auth whoami --json` reuses an existing `cf` login to discover
the account; otherwise enter its ID manually. The captured account-scoped
Cloudflare API token is passed only through the environment to the repository’s
pinned Wrangler, so a separate `wrangler login` is unnecessary. Wrangler
performs the initial Worker deployment and sets public variables with
`deploy --keep-vars --var`; it writes Worker secrets via `secret bulk` over
stdin, never as command arguments. The dashboard remains available as a
fallback. Automated deployments preserve public variables with `keep_vars:
true`. The state file contains credentials: delete it after setup if a local
copy is undesirable. Routine Worker deployments need no wizard or operator
action.

The private App's registration has global repository permissions; GitHub does
not support per-installation permission differences (names match the GitHub App
settings UI, with REST API permission keys in parentheses where they differ):

| Permission                                 | Access                |
| ------------------------------------------ | --------------------- |
| Actions                                    | **Read & write**      |
| Checks                                     | Read & write          |
| Code scanning alerts (`security_events`)   | Read-only             |
| Commit statuses (`statuses`)               | Read-only             |
| Contents                                   | **Read-only**         |
| Dependabot alerts (`vulnerability_alerts`) | Read-only             |
| Discussions                                | Read-only             |
| Issues                                     | Read & write          |
| Metadata                                   | Read-only (automatic) |
| Pull requests                              | Read & write          |

If you update repository permissions on an already-installed App, open
[the App installation list](https://github.com/settings/installations) and
click **Accept new permissions** so existing installations receive them.

`Actions: write` is required globally for GitHub’s `workflow_dispatch` REST
endpoint; the Worker fixes dispatch to `Soulike/ai-review-workflow`, ref
`main`, workflow `app-review.yml`. Its central token is restricted to the
`ai-review-workflow` repository and requests only `actions: write`. Consumer
tokens are separate: the Worker requests `checks: write`, `metadata: read`,
and `pull_requests: read` (no Actions write or Contents write); central
preparation/agent reads a single consumer, publication has single-consumer
issues/pull-request writes, and progress and terminal reporting each request
only `checks: write`.
The App never requests `contents: write`. These are token-level restrictions,
not separate GitHub installation permissions; a holder of the App private key
can mint other permitted tokens. See [Worker token boundaries](../worker/README.md#interface).

Central GitHub Actions settings (never consumer settings):

| Kind     | Name                        | Use                                                                                                                                        |
| -------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Variable | `AI_REVIEW_APP_CLIENT_ID`   | App client ID for Actions token minting (not numeric ID)                                                                                   |
| Variable | `AI_REVIEW_APP_SLUG`        | App URL slug; authenticates `<slug>[bot]` and must match literal `sandbox.mcp.trusted-bots` entries in `.github/workflows/app-review-*.md` |
| Secret   | `AI_REVIEW_APP_PRIVATE_KEY` | Same PEM as the Worker; used by Actions token minting                                                                                      |
| Secret   | `DEEPSEEK_API_KEY`          | Preferred search MCP; at least one search key required                                                                                     |
| Secret   | `TAVILY_API_KEY`            | Fallback search MCP                                                                                                                        |
| Secret   | `CLOUDFLARE_API_TOKEN`      | Workers Scripts: Edit for the intended account                                                                                             |
| Secret   | `CLOUDFLARE_ACCOUNT_ID`     | Intended Cloudflare account                                                                                                                |

Cloudflare Worker bindings:

| Kind     | Name                     | Use                                     |
| -------- | ------------------------ | --------------------------------------- |
| Variable | `GITHUB_APP_ID`          | Numeric App ID, stored as a string      |
| Variable | `AI_REVIEW_APP_SLUG`     | The same App URL slug                   |
| Secret   | `GITHUB_APP_PRIVATE_KEY` | Same App PEM as central Actions         |
| Secret   | `GITHUB_WEBHOOK_SECRET`  | Shared with the GitHub App webhook form |

`GITHUB_API_BASE_URL` / `GITHUB_API_URL` are optional fake-test overrides
only; do not configure them for production. The [automated deployment
workflow](../.github/workflows/deploy-worker.yml) runs Worker checks before
deploying `main`; Cloudflare credentials are only exposed to its deploy step.
To verify a pilot, use a fresh public PR and confirm the Check Run, publication,
and public central log; this guide does not claim a live pilot was provisioned.

## Legacy reusable workflow

The legacy `ai-review.yml` caller remains supported during coexistence; it
follows `@main` directly. Do not enable both paths on the same repository at
once. While `Soulike/ai-review-workflow` still uses its legacy `review-pr.yml`
caller during migration, its `.github/ai-review.yml` (`enabled: false`) keeps
the installed App from double-reviewing the central repository until cutover.
The sections below apply only to legacy consumers.

### Source map

Read the authoritative source files directly when you need exact defaults,
error behavior, or schemas:

- Public inputs, defaults, and caller permission contract:
  [`.github/workflows/ai-review.yml`](../.github/workflows/ai-review.yml)
- Input validation (`reasoning-effort`, `review-prompt-path`) and containment:
  [`scripts/lib/review-settings.ts`](../scripts/lib/review-settings.ts)
- Additive consumer `checklists-path` validation and staging:
  [`scripts/lib/checklists.ts`](../scripts/lib/checklists.ts)
- Unconditional hook configuration and workspace agent cleanup:
  [`scripts/lib/agent-guardrails.ts`](../scripts/lib/agent-guardrails.ts)
- Pre-agent comment-memory origin verification and slot cleanup:
  [`scripts/lib/comment-memory.ts`](../scripts/lib/comment-memory.ts)
- Search secret routing and gate checks:
  [`scripts/lib/search-mcp.ts`](../scripts/lib/search-mcp.ts),
  [`scripts/engine-gate.ts`](../scripts/engine-gate.ts),
  [`scripts/review-gate.ts`](../scripts/review-gate.ts)

### Prerequisites

- **Copilot CLI entitlement:** The caller passes `GITHUB_TOKEN` with
  `copilot-requests: write`, which requires repository/organization Copilot CLI
  Actions access per [GitHub's prerequisites](https://docs.github.com/en/copilot/how-tos/copilot-cli/use-copilot-cli-in-actions)
  (a personal subscription alone is insufficient).
- **Actor permission gate:** Reviews run only when the triggering actor has
  `admin`, `maintain`, or `write` access to the consumer repository.
- **Public-repo `pull_request_target` event policy:** GitHub's [default event policy](https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target#default-policy-for-pull_request_target)
  blocks `pull_request_target` in public repositories lacking an **Active**
  Actions event policy (under **Settings → Actions → Policies**, or org/enterprise
  policy) allowing `pull_request_target` for the caller workflow path; GitHub's
  announced enforcement date is **December 2, 2026** (private/internal repos are
  exempt). Configuring the shared workflow repo does not cover callers.
- **Search secret (`DEEPSEEK_API_KEY` or `TAVILY_API_KEY`):** Map explicitly in
  `secrets:` (never `secrets: inherit`, PATs, `COPILOT_GITHUB_TOKEN`, or
  `GH_AW_*` overrides). Non-empty `DEEPSEEK_API_KEY` selects
  `@soulike/deepseek-web-mcp` (`@latest`) and ignores `TAVILY_API_KEY`;
  otherwise `TAVILY_API_KEY` is used; missing both fails setup.

### Call the workflow

Invoke `Soulike/ai-review-workflow/.github/workflows/ai-review.yml@main` from a
job's `uses:` under `.github/workflows/` (such as `review-pr.yml`; avoid
`review-deepseek-web-mcp.lock.yml` and `review-tavily-mcp.lock.yml`, which
collide with compiled engine lockfile checks) once per workflow run (repeated or
matrix calls collide on artifact names):

- Trigger only on `pull_request_target` (other events fail setup).
- Grant every permission in the example below (mirroring
  [`.github/workflows/ai-review.yml`](../.github/workflows/ai-review.yml));
  reusable workflows cannot elevate caller permissions. Stateful **incremental
  reviews** require no new caller permissions (`contents: read` and
  `actions: read` stay unchanged, and no memory branch is created): the
  existing `issues: write` and `pull-requests: write` grants cover PR review
  publication, the collapsed `Comment Memory` bot comment, and best-effort
  `[aw] Detection Runs` reporting when threat detection warns or fails (never
  masking a failed **review gate**).
- Include `opened`, `reopened`, `ready_for_review`, `synchronize`, and
  `converted_to_draft` with per-PR `concurrency` (`cancel-in-progress: true`) so
  draft conversions and new heads cancel superseded runs.

```yaml
name: Review pull request

on:
  pull_request_target:
    types: [opened, reopened, ready_for_review, synchronize, converted_to_draft]

permissions: {}

jobs:
  review:
    name: Review
    concurrency:
      group: ${{ github.workflow }}-ai-review-pr-${{ github.event.pull_request.number }}
      cancel-in-progress: true
    permissions:
      actions: read
      checks: read
      contents: read
      discussions: read
      issues: write
      pull-requests: write
      security-events: read
      statuses: read
      vulnerability-alerts: read
      copilot-requests: write
    uses: Soulike/ai-review-workflow/.github/workflows/ai-review.yml@main
    with:
      reasoning-effort: high
    secrets:
      DEEPSEEK_API_KEY: ${{ secrets.DEEPSEEK_API_KEY }}
```

### Configure inputs, criteria, and checklists

Pass optional `with` inputs defined in [`.github/workflows/ai-review.yml`](../.github/workflows/ai-review.yml)
(such as `model`, `review-prompt-path`, `checklists-path`, and
`network_allowed`, using literals or `vars.*`):

- **`base`-only governance with three-dot PR diffs:** Consumer instructions,
  `review-prompt-path`, and `checklists-path` are always read from the PR
  event's `base` commit, never the proposed `head` or an older `merge-base`, so
  landed rules on your default branch govern stale pull requests immediately.
  Both paths must be relative and resolve inside the repo after symlinks. Full
  review code diffs compare `merge-base(base, head)..head` (matching GitHub's
  PR Files Changed view) so post-fork commits on the target branch are not
  reported as phantom deletions.
- **`review-prompt-path`:** `.md`/`.markdown` repository-wide baseline criteria
  only. Do not prescribe output formatting or ask the **reviewer** to run
  candidate tests, edit code, or merge; it cannot override execution, safety, or
  gate rules.
- **Output, incremental memory, and verdict contract:** Core review methodology
  and built-in **review checklists** come from the live `knowledge-base`
  `workflow-review-pull-request` Skill. Completed reviews publish inline
  comments and one consolidated `COMMENT` review following
  `workflow-review-pull-request`'s output contract (recording applied built-in
  and `consumer:<id>` **review checklists** in its metadata footer, alongside
  `gh-aw`'s generated CI execution and model provenance footer), and maintain
  one collapsed `Comment Memory` (`ai-review-state`) bot comment on the PR.
  Review prose does not replace human approval; the **review gate** reads a
  separate structured **review verdict** (`approved`, or `needs-change` when any
  open blocking finding exists under `workflow-review-pull-request`—new or
  carried over from earlier rounds until verified resolved, reclassified, or
  withdrawn on current `head`).
  - **Automatic Full vs. Incremental reviews:** A run falls back to a **Full**
    `merge-base..head` review whenever no valid prior `ai-review-state`
    baseline exists, the event `base` SHA changed, branch history was
    rewritten (`reviewed_head_sha` is not an ancestor of `head` or is
    unavailable in Git), or `workflow-review-pull-request` requires a
    full-review reset. Otherwise, follow-up pushes and same-head reruns run as
    **incremental reviews** under `workflow-review-pull-request`, evaluating new
    deltas, PR-level updates since the prior review, open blockers, and any
    active cross-round obligations with active-scope **review checklist**
    selection (or an incremental fast path when eligible). Failed, cancelled,
    or incomplete runs never overwrite **review memory**, and if a partial
    publication failure persists memory before PR review submission fails, the
    next run detects the missing published review and recovers via a full
    review.
- **`checklists-path` (additive custom checklists):** Built-in **review
  checklists** are encapsulated inside `knowledge-base`'s
  `workflow-review-pull-request` Skill and cannot be overridden or disabled by
  identifier. Configure `checklists-path` only when you want additive
  repository-specific **review checklists** loaded on demand alongside those
  built-ins. Every `*.md` file under `checklists-path` is validated fail-closed
  with a lowercase kebab-case stem staged under a distinct `consumer:<id>`
  identifier (even if the filename matches an internal built-in checklist name;
  `.github/agents` and `.claude/agents` are not loaded). Each checklist allows
  only required `description` (applicability and exclusion boundary used for
  on-demand semantic selection) and optional matching `name`; unknown keys fail
  setup.

  ```markdown
  ---
  name: billing-invariants
  description: >-
    Reviews ledger, invoicing, and currency rounding logic whenever billing
    calculations change. Excludes UI layout and general HTTP routing.
  ---

  # Billing invariants checklist

  Check integer minor-unit arithmetic, idempotent charge keys, and refund bounds.
  ```

- **`network_allowed`:** Comma-separated domains (including subdomains) or gh-aw
  ecosystems added to the defaults (`github` + active search backend host); see
  [gh-aw's network reference](https://github.github.com/gh-aw/reference/network/#caller-extensible-allowlist-networkallowed-input).

### Verify and require the gate

An introducing PR cannot verify a new `pull_request_target` workflow. After the
caller and any configured prompt/checklist files reach the default branch:

1. Trigger a supported event on a fresh ready PR and confirm the Actions run
   succeeds end-to-end (plus **Settings → Actions → Policy insights** for
   public repos).
2. Confirm `github-actions[bot]` published a `COMMENT` review for the reviewed
   head and created or updated the collapsed `Comment Memory` bot comment
   (`needs-change` from open blocking findings fails the gate; `approved`
   passes it).
3. Require `<Caller Job Name> / AI review gate` (`Review / AI review gate` in
   the example) in branch protection/rulesets while keeping human merge approval
   and candidate CI.

### Drafts, changes, and recovery

Draft PRs skip inference and fail the gate. Each run evaluates its event's fixed
`base` and `head` revisions: push new commits (triggering a fresh PR event) to
review a new head, or rerun the latest run to re-evaluate the same head after
PR discussion or check updates. There is no manual force-full-review trigger;
opening a new PR gives a fresh full review outside the automatic full-review
conditions.

- **`needs-change` verdict:** Fix open blocking findings and push (triggering
  an **incremental review**), or—when counter-evidence in PR comments, an
  updated PR description, or a newly passing external check resolves the
  concern on the same commit—use **Re-run all jobs** for a same-head
  **incremental review** without pushing an empty commit. Re-running only
  `AI review gate` cannot clear `needs-change`.
- **Comment-memory origin guard failure:** Pre-agent preparation verifies PR
  issue comments via the GitHub API and fails closed before agent startup if
  any non-`github-actions[bot]` comment (or bot comment missing a `gh-aw`
  provenance marker) contains a `gh-aw-comment-memory` block, or if
  materialized `ai-review-state.md` does not match a trusted bot comment.
  Inspect the comment ID and URL reported in the `Prepare trusted review
evidence` step log, remove the untrusted comment, and rerun.
- **Model unavailable or substituted:** Choose a model available to Copilot CLI
  in Actions (or `auto`) on the default branch and trigger a fresh PR event.
- **Failed stages or incomplete review:** Inspect logs, fix the cause, and use
  **Re-run failed jobs**. Re-running only `AI review gate` rechecks the
  existing outcome without re-running upstream stages or republishing.
- **Expired or conflicting artifacts:** Verdict artifacts expire after **30
  days**; use **Re-run all jobs**.
- **Broken upstream `@main`:** Report the run URL and workflow SHA; follow admin
  recovery rather than manufacturing a passing check.
