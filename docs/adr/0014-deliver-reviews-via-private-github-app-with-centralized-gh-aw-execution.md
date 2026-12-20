# Deliver reviews via a Private GitHub App with centralized gh-aw execution

This supersedes the reusable-workflow distribution model in
[ADR 0001](0001-own-the-review-pipeline-in-a-reusable-workflow.md) (after a
coexistence migration period) and partially updates
[ADR 0004](0004-public-distribution-with-collaborator-pull-requests.md),
[ADR 0008](0008-use-stateless-structured-review-results.md), and
[ADR 0012](0012-use-stateful-incremental-reviews-with-comment-memory.md) for
App-dispatched runs while retaining the single **reviewer**, progressive
**review checklists**, `workflow-review-pull-request` Skill delegation, and
`gh-aw` isolation model ([ADR 0003](0003-follow-latest-review-skills.md),
[ADR 0006](0006-test-candidate-code-in-separate-ci.md),
[ADR 0007](0007-retain-the-existing-agent-isolation-model.md),
[ADR 0011](0011-use-single-reviewer-with-progressive-review-checklists.md), and
[ADR 0013](0013-adopt-knowledge-base-pull-request-review-skill.md)).

Deliver pull-request reviews through a centrally operated **Private GitHub
App** paired with a thin Cloudflare Workers webhook control plane and
centralized `gh-aw` execution inside this repository. **Consumer repositories**
onboard by installing the App with zero workflow files, zero Actions secrets,
zero repository variables, and no `pull_request_target` event policy; they
configure branch protection or rulesets against the fixed `AI Review` Check Run
**review gate** and optionally customize review behavior through a
`base`-pinned **repository review configuration** (`.github/ai-review.yml`).

- **Control plane (Cloudflare Workers, Free plan):** Validates GitHub webhook
  HMAC signatures, enforces the public-repository visibility boundary (refusing
  `repository.private === true` fail-closed so private code never enters public
  Actions logs), verifies that the triggering actor holds `admin`, `maintain`,
  or `write` access on the **consumer repository**, cancels any superseded
  in-progress `AI Review` Check Run on `synchronize` or `converted_to_draft`,
  creates the `AI Review` Check Run (`in_progress`) on `head_sha`, and
  dispatches this repository's outer `workflow_dispatch` review workflow.
  Supported triggers are pull-request lifecycle events (`opened`, `reopened`,
  `ready_for_review`, `synchronize`, `converted_to_draft`), native Check Run
  `Re-run` (`check_run.rerequested`), and PR comment commands (`/review` for a
  same-head **incremental review** and `/review full` for an explicit full
  review). Worker updates deploy automatically from `main` via GitHub Actions
  after passing checks (`deploy-worker.yml`).
- **Central execution plane (this public repository + `gh-aw` v1.2.2+):**
  All execution credentials (`AI_REVIEW_APP_PRIVATE_KEY`, `DEEPSEEK_API_KEY`,
  `TAVILY_API_KEY`) and upstream defaults (`config/review-defaults.json`,
  starting at `gpt-6.1-sol` and `xhigh`) live once in this repository; Copilot
  inference continues using this personal repository's `GITHUB_TOKEN`
  (`copilot-requests: write`). An outer `workflow_dispatch` wrapper enforces
  per-PR concurrency (`repo + pr_number`, `cancel-in-progress: true`), checks
  live PR `head_sha` freshness before inference, loads optional
  `.github/ai-review.yml` strictly from `base_sha` (v1 schema: `enabled`,
  `model`, `reasoning_effort`, `review_prompt_path`, `checklists_path`,
  `network_allowed`; unknown keys fail closed), selects the active search MCP
  backend, and invokes the compiled `gh-aw` engine via `workflow_call` with
  resolved inputs. A final `report_check_run` job maps the **review gate**
  outcome onto the consumer PR's `AI Review` Check Run with `details_url`
  pointing to the Actions run.
- **Preserved `gh-aw` security and state boundaries:** All `gh-aw` protections
  remain enabled without disabling any guard: AWF network egress firewall
  (including `network.allowed-input` fed from the outer `workflow_call`),
  `threat-detection`, `record_review_verdict`, and `safe_outputs` VM
  isolation. `tools.github.github-app` mints a single-repository read-only App
  installation token for the `agent` job, while `safe-outputs.github-app` mints
  a single-repository write token in the separate `safe_outputs` job with
  `target-repo`, `target`, and `commit-id` pinned to the dispatched PR and
  `head_sha` (revoking tokens automatically). Cross-repo `comment-memory`
  (`ai-review-state`) continues storing **review memory**, with pre-agent
  origin verification authenticating the App's `<app-slug>[bot]` identity.
- **Least-privilege non-approving boundary:** The App is **never** granted
  `contents: write`. It submits non-binding `COMMENT` reviews and enforces the
  **review gate** exclusively through the `AI Review` Check Run, keeping AI
  gating orthogonal to human merge approvals.

## Considered options

- **Retaining repository-level reusable workflows as the sole delivery model
  (ADR 0001):** Even after moving model defaults upstream, GitHub Actions still
  requires every **consumer repository** to maintain a caller workflow file,
  configure public `pull_request_target` event policies, and duplicate search
  MCP API keys per repository (GitHub personal accounts lack account-level
  shared Actions secrets, and moving personal repositories into a free
  organization breaks personal-seat `GITHUB_TOKEN` Copilot CLI billing).
  Keeping implementation credentials inside every consumer leaks operational
  concerns across the consumer boundary.
- **Fully self-hosted GitHub App server (e.g., Vultr VPS running execution
  containers directly):** Eliminates GitHub Actions queueing, but forfeits
  `gh-aw`'s AWF network firewall, `threat-detection`, and ephemeral
  GitHub-hosted VM isolation, adds ongoing VPS/TLS/container/queue operations
  ($10–$24/month for execution-sized instances), and forces managing rotating
  personal fine-grained PATs for Copilot CLI instead of short-lived Actions
  `GITHUB_TOKEN`s.
- **Centralized GitHub Actions without `gh-aw` (direct Copilot CLI + custom
  two-job publisher):** Avoids `gh-aw` compilation, but forces reimplementing
  and maintaining sandboxing, egress filtering, threat detection, and safe
  output transport by hand. Mechanical verification against `gh-aw` v1.2.2
  confirmed that an outer `workflow_dispatch` calling a compiled `workflow_call`
  engine natively supports cross-repo `github-app` read/write token scoping,
  dynamic `target-repo`/`target`/`commit-id` pinning, `network.allowed-input`,
  and cross-repo `comment-memory` with zero security checks disabled.
- **Making the App a native PR reviewer that submits counting `APPROVE`
  reviews:** Rejected on platform and governance grounds. GitHub does not allow
  third-party GitHub Apps in the native PR `Reviewers` picker or
  `requested_reviewers` API, and counting a GitHub App's `APPROVE` toward
  ruleset required approvals requires granting `contents: write` (direct
  code-push permission) while conflating AI review checks with human merge
  accountability.
- **Moving review memory to Cloudflare KV/D1 instead of `gh-aw`
  `comment-memory`:** Would remove the collapsed PR `Comment Memory` comment,
  but introduces an authenticated external state API between Actions and
  Cloudflare and drops `threat-detection` scanning over persisted memory.
- **Using a private central execution repository from day one:** Protects
  private consumer logs immediately, but forfeits unlimited free Actions
  minutes and direct public Check Run `Details` log visibility for public
  consumers. Starting on this public repository with fail-closed rejection of
  private consumers minimizes cost and preserves transparency while keeping a
  future `repository.private` route to a private runner repository backward
  compatible.

## Consequences

- **Zero-boilerplate consumer onboarding:** Installing the App on a public
  **consumer repository** enables reviews immediately with no workflow file, no
  secrets, and no repository variables; only `AI Review` branch-protection
  configuration and optional `.github/ai-review.yml` remain consumer-owned.
- **Centralized operations and secret isolation:** Rotating search API keys,
  switching between DeepSeek and Tavily backends, or updating default models
  happens once in this repository without touching any **consumer repository**.
- **Explicit Check Run cancellation responsibility:** Because GitHub Actions
  `concurrency: cancel-in-progress: true` skips subsequent `if: always()` jobs
  on cancelled workflow runs, the Cloudflare Worker explicitly marks superseded
  in-progress `AI Review` Check Runs as `cancelled` on `synchronize` and
  `converted_to_draft`, while `prepare_dispatch` checks live `head.sha`
  freshness before starting inference.
- **Coexistence and staged cutover:** App-dispatched workflows and `worker/`
  will be added alongside the existing `ai-review.yml` reusable workflow so
  active consumers can migrate and verify one repository at a time before a
  follow-up contraction removes the legacy reusable-workflow entrypoint.
- **Public-consumer scope until a private route is added:** Private
  **consumer repositories** are rejected fail-closed at the Worker until a
  dedicated private execution repository route is introduced.
