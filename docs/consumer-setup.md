# Consumer setup

Connect a **consumer repository** to `Soulike/ai-review-workflow` for
pull-request `COMMENT` reviews and a required **review gate**. The workflow
runs Copilot CLI on GitHub-hosted Linux runners on GitHub.com (no local `pnpm`
or `gh-aw` installation; GitHub Enterprise Server and alternative provider
credentials are outside this interface). Consumers follow `@main` directly.

For canonical terms, see [the domain language](../GLOSSARY.md).

## Source map

Read the authoritative source files directly when you need exact defaults,
error behavior, or schemas:

- Public inputs, defaults, and caller permission contract:
  [`.github/workflows/ai-review.yml`](../.github/workflows/ai-review.yml)
- Input validation (`reasoning-effort`, `review-prompt-path`) and containment:
  [`scripts/lib/review-settings.ts`](../scripts/lib/review-settings.ts)
- Built-in specialist IDs and applicability boundaries:
  [`reviewers/`](../reviewers/)
- Specialist loading, `reviewers-path` / `disabled-reviewers` validation:
  [`scripts/lib/reviewers.ts`](../scripts/lib/reviewers.ts)
- Search secret routing and gate checks:
  [`scripts/lib/search-mcp.ts`](../scripts/lib/search-mcp.ts),
  [`scripts/engine-gate.ts`](../scripts/engine-gate.ts),
  [`scripts/review-gate.ts`](../scripts/review-gate.ts)

## Prerequisites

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

## Call the workflow

Invoke `Soulike/ai-review-workflow/.github/workflows/ai-review.yml@main` from a
job's `uses:` under `.github/workflows/` (such as `review-pr.yml`; avoid
`review-deepseek-web-mcp.lock.yml` and `review-tavily-mcp.lock.yml`, which
collide with compiled engine lockfile checks) once per workflow run (repeated or
matrix calls collide on artifact names):

- Trigger only on `pull_request_target` (other events fail setup).
- Grant every permission in the example below (mirroring
  [`.github/workflows/ai-review.yml`](../.github/workflows/ai-review.yml));
  reusable workflows cannot elevate caller permissions, and `issues: write`
  allows best-effort `[aw] Detection Runs` reporting when threat detection warns
  or fails (never masking a failed **review gate**).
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

## Configure inputs, criteria, and specialists

Pass optional `with` inputs defined in [`.github/workflows/ai-review.yml`](../.github/workflows/ai-review.yml)
(such as `model`, `review-prompt-path`, `reviewers-path`, `disabled-reviewers`,
and `network_allowed`, using literals or `vars.*`):

- **`base`-only evaluation rule:** Consumer instructions, `review-prompt-path`,
  and `reviewers-path` are always read from the PR event's `base` commit, never
  the proposed `head`. Land updates on your default branch before relying on
  them. Both paths must be relative and resolve inside the repo after symlinks.
- **`review-prompt-path`:** `.md`/`.markdown` repository-wide baseline criteria
  only. Do not prescribe output formatting or ask reviewers to run candidate
  tests, edit code, or merge; it cannot override execution, safety, or gate
  rules.
- **Output and verdict contract:** Completed reviews publish inline comments
  and one consolidated `COMMENT` review in the PR description's main language
  (English fallback) in a single reviewer voice (no per-comment specialist
  attribution). Review prose does not replace human approval; the **review
  gate** reads a separate structured **review verdict** (`approved`, or
  `needs-change` when `high`/`medium` findings exist).
- **`reviewers-path` and `disabled-reviewers`:** Active specialists resolve as
  built-ins ([`reviewers/`](../reviewers/)) → `reviewers-path` additions and
  same-ID overrides → `disabled-reviewers` removals (at least one specialist
  must remain enabled; disabling `correctness-and-design` risks zero-match
  fallback to the **main reviewer**). Only `*.agent.md` files under
  `reviewers-path` are loaded (`.github/agents` and `.claude/agents` are not
  auto-discovered). Each profile allows only `description` (used for semantic dispatch)
  and optional matching `name`; `model`, `mcp-servers`, `tools`, or extra keys
  fail setup (specialists inherit the run's model and tools). Accounting tracks
  per-specialist `reported`/`adopted` counts alongside deduplicated totals, and
  unrecovered specialist failures fail the gate as incomplete.

  ```markdown
  ---
  name: billing-invariants
  description: >-
    Reviews ledger, invoicing, and currency rounding logic whenever billing
    calculations change. Excludes UI layout and general HTTP routing.
  ---

  # Billing invariants specialist

  Check integer minor-unit arithmetic, idempotent charge keys, and refund bounds.
  ```

- **`network_allowed`:** Comma-separated domains (including subdomains) or gh-aw
  ecosystems added to the defaults (`github` + active search backend host); see
  [gh-aw's network reference](https://github.github.com/gh-aw/reference/network/#caller-extensible-allowlist-networkallowed-input).

## Verify and require the gate

An introducing PR cannot verify a new `pull_request_target` workflow. After the
caller and any configured prompt/specialist files reach the default branch:

1. Trigger a supported event on a fresh ready PR and confirm the Actions run
   succeeds end-to-end (plus **Settings → Actions → Policy insights** for
   public repos).
2. Confirm `github-actions[bot]` published a `COMMENT` review for the reviewed
   head (`high`/`medium` findings fail the gate; `approved` passes it).
3. Require `<Caller Job Name> / AI review gate` (`Review / AI review gate` in
   the example) in branch protection/rulesets while keeping human merge approval
   and candidate CI.

## Drafts, changes, and recovery

Draft PRs skip inference and fail the gate. Each run evaluates its event's fixed
`base..head` revisions without rechecking current PR state or deduplicating
comments on rerun; trigger a new PR event to review a new head.

- **`needs-change` verdict:** Address or discuss findings; re-running the gate
  alone cannot pass it.
- **Model unavailable or substituted:** Choose a model available to Copilot CLI
  in Actions (or `auto`) on the default branch and trigger a fresh PR event.
- **Failed stages or unrecovered specialist failure/timeout:** Inspect logs, fix
  the cause, and use **Re-run failed jobs**. Re-running only `AI review gate`
  rechecks the existing outcome without re-running upstream stages or
  republishing.
- **Expired or conflicting artifacts:** Verdict artifacts expire after **30
  days**; use **Re-run all jobs**.
- **Broken upstream `@main`:** Report the run URL and workflow SHA; follow admin
  recovery rather than manufacturing a passing check.
